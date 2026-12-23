#!/usr/bin/env bash
#
# OpenWA backup.
#
# Captures the load-bearing state needed to restore a working install:
#   - main.sqlite   - auth (API keys, browser sessions), audit log, and plugin tables when
#                     MAIN_DATABASE_TYPE=sqlite (default); omitted when MAIN_DATABASE_TYPE=postgres
#                     (captured by pg_dump when sharing PostgreSQL with DATABASE_TYPE=postgres)
#   - data store    - openwa.sqlite (SQLite) OR a pg_dump (when DATABASE_TYPE=postgres)
#   - sessions/     — whatsapp-web.js LocalAuth session data
#   - baileys/      — Baileys engine authentication state
#   - media/        — the local media dir (STORAGE_LOCAL_PATH), archived whenever it exists. Under
#                     STORAGE_TYPE=s3 it holds media the app could not write to the bucket
#                     (unreachable, or no credentials) and, after a move from local storage, the
#                     old local media until docs/14 Storage Migration Step 6 cleans it up;
#                     the bucket's contents are not archived and need a backup of their own
#   - plugin-packages/ — installed plugin packages from PLUGINS_DIR
#   - plugin-state/    — registry and persisted ctx.storage state under PLUGIN_STATE_DIR/plugins
#                        (default: <data dir>/plugins)
#   - .env.generated and .api-key — dashboard config and plaintext bootstrap admin key
#
# The previous runbook backed up the wrong file (openwa.db) and omitted main.sqlite,
# so a "successful" backup silently lost every API key and all audit history.
#
# Usage:
#   ./scripts/backup.sh [--allow-partial]
# Options:
#   --allow-partial   permit creating a partial archive when MAIN_DATABASE_TYPE=postgres targets
#                     a separate PostgreSQL host/port/database/schema or DATABASE_TYPE is not postgres
#                     (also enabled via OPENWA_BACKUP_ALLOW_PARTIAL=1)
# Environment:
#   MAIN_DATABASE_NAME  auth/audit SQLite file (default: <data dir>/main.sqlite)
#   DATABASE_NAME       data-store SQLite file (default: <data dir>/openwa.sqlite; sqlite only)
#                       Both resolve EXACTLY like the app: the environment first (a value of only
#                       blanks counts as unset), then ./.env, then <data dir>/.env.generated,
#                       otherwise the app's ./data default (see lib-env.sh).
#   OPENWA_DATA_DIR   the app's ./data directory, such as a volume's mountpoint on the host
#                     (default: ./data); the ./data defaults, and a ./data/... path read from ./.env
#                     or .env.generated, are taken under it
#   BACKUP_DIR        where archives are written (default: ./backups)
#   DATABASE_TYPE     sqlite (default) | postgres
#   MAIN_DATABASE_TYPE sqlite (default) | postgres (when postgres, main.sqlite is skipped)
#   SESSION_DATA_PATH, BAILEYS_AUTH_DIR, STORAGE_LOCAL_PATH, PLUGINS_DIR
#                     override the corresponding state directories
#   PLUGIN_STATE_DIR  root whose plugins/ holds the plugin registry and ctx.storage (default: the
#                     data dir)
#   BOOTSTRAP_KEY_FILE  the plaintext admin key to archive (default: <data dir>/.api-key)
#                     These paths resolve through the same layers as the databases.
#   POSTGRES_SCHEMA   for postgres: a schema other than public is dumped alone (the database may hold
#                     other applications' schemas), with the pg_trgm and unaccent extensions, and
#                     pgcrypto when it lives in that schema (PostgreSQL 12 and older), behind a prelude
#                     that moves an existing copy of the schema aside on load; database.schema in the
#                     archive names it. That dump needs pg_dump 14 or newer (the image ships 17), which
#                     the run checks first. public dumps the whole database, as before.
#   For postgres: DATABASE_URL, or DATABASE_HOST/PORT/USERNAME/PASSWORD/NAME
#                     DATABASE_URL is read by this script only (the app uses the DATABASE_* keys)
#                     and wins over them when set. It is passed to pg_dump as an argument, which
#                     other local users can read in the process list, so leave the password out of
#                     it and supply PGPASSWORD or ~/.pgpass instead; the DATABASE_* path already
#                     passes DATABASE_PASSWORD through PGPASSWORD.
#   DATABASE_SSL, DATABASE_SSL_REJECT_UNAUTHORIZED
#                     pg_dump makes the app's TLS check: sslmode=verify-full against the CA roots
#                     Node trusts (NODE_EXTRA_CA_CERTS included), or require when the second is
#                     false. Without node it uses sslrootcert=system, which needs libpq 16+ and a
#                     system CA store. PGSSLMODE and PGSSLROOTCERT, when set, take precedence.
#                     verify-full also matches the host pg_dump connects to, DATABASE_URL's
#                     included, against the certificate, so name the host the certificate carries.
#
# Failure policy: a missing source database is FATAL (no silent empty backup), and the finished
# archive must contain every configured database or it is deleted and the run fails. The archive
# takes its final name only once complete, so a failed tar leaves no truncated
# openwa-backup-*.tar.gz. When the sqlite3 CLI is unavailable, backup refuses any database carrying
# a non-empty -wal sidecar (uncheckpointed WAL data); otherwise the databases are plain-copied
# (possibly torn if the app is live) and the archive carries a CONSISTENCY-WARNING marker that
# restore.sh surfaces.
#
# Engine authentication state (sessions/, baileys/) is copied, not snapshotted: the engines rewrite
# it while they run, so an online backup can hold a copy torn mid-write. When a whatsapp-web.js
# profile is open or Baileys state is present, the archive carries an ENGINE-STATE-NOTE that
# restore.sh prints without refusing (--strict gates only the database marker). For a copy that is
# consistent by construction, stop the sessions (or the container) first.
#
set -euo pipefail
# The archive now contains bootstrap credentials and generated database secrets. Never inherit a
# permissive operator umask for newly-created backup artifacts.
umask 077

ALLOW_PARTIAL=0
if [ "${OPENWA_BACKUP_ALLOW_PARTIAL:-}" = "1" ] || [ "${OPENWA_BACKUP_ALLOW_PARTIAL:-}" = "true" ]; then
  ALLOW_PARTIAL=1
fi
for arg in "$@"; do
  case "$arg" in
    --allow-partial)
      ALLOW_PARTIAL=1
      ;;
    -h | --help)
      echo "Usage: $0 [--allow-partial]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--allow-partial]" >&2
      exit 1
      ;;
  esac
done

# OPENWA_DATA_DIR and BACKUP_DIR steer the script itself and are never written to an env file, so
# they stay environment-only. Everything below them is application configuration and must be read
# through the same layers the app reads (see lib-env.sh).
DATA_DIR="${OPENWA_DATA_DIR:-./data}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
# shellcheck source=scripts/lib-env.sh
. "$(dirname "$0")/lib-env.sh"
DATABASE_TYPE="$(openwa_resolve DATABASE_TYPE sqlite)"
MAIN_DATABASE_TYPE="$(openwa_resolve MAIN_DATABASE_TYPE sqlite)"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"

# Database paths resolve exactly like the app: an explicit environment value wins, then ./.env, then
# the dashboard's <data dir>/.env.generated, otherwise the app's ./data default. That default, like
# the state directories below, is relative to the app's working directory, so it is taken under
# OPENWA_DATA_DIR: on the host, the cwd's ./data is not the one the app writes.
if [ "$MAIN_DATABASE_TYPE" != "postgres" ]; then
  MAIN_DB="$(openwa_resolve MAIN_DATABASE_NAME "${DATA_DIR%/}/main.sqlite" path)"
fi
# With DATABASE_TYPE=postgres, DATABASE_NAME names the database instead, read below only when pg_dump
# needs it, so a line for it the scripts cannot parse stops only a backup that uses it.
if [ "$DATABASE_TYPE" != "postgres" ]; then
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
# key's name keeps the export of a key in the environment, which restore.sh reads by name.
PLUGIN_STATE_ROOT="$(openwa_resolve PLUGIN_STATE_DIR "$DATA_DIR" path)"
PLUGIN_STATE_TARGET="$PLUGIN_STATE_ROOT/plugins"
GENERATED_ENV="$DATA_DIR/.env.generated"
# The app writes the generated admin key to BOOTSTRAP_KEY_FILE when that is set.
ADMIN_KEY_FILE="$(openwa_resolve BOOTSTRAP_KEY_FILE "$DATA_DIR/.api-key" path)"

log() { echo "[backup] $*"; }

# Check the destination before staging anything. The shipped container's root filesystem is
# read-only, so the default ./backups (/app/backups) cannot be created there; failing only at the
# end would first copy every database, session and media file into the staging directory.
if ! mkdir -p "$BACKUP_DIR" 2>/dev/null || [ ! -w "$BACKUP_DIR" ]; then
  log "ERROR: BACKUP_DIR=$BACKUP_DIR is not writable; point BACKUP_DIR at a writable, persistent directory (inside the container use BACKUP_DIR=/app/data/backups: staging defaults to BACKUP_DIR unless TMPDIR is set, keeping large copies out of the container /tmp tmpfs or capped emptyDir)"
  exit 1
fi

# Stage inside TMPDIR if the operator set one; otherwise default to BACKUP_DIR (already verified
# writable above) so an unconfigured container run never spills a full dataset into /tmp (tmpfs in
# docker compose or capped emptyDir in Kubernetes) and OOM-kills/evicts the running gateway.
STAGE_ROOT="${TMPDIR:-$BACKUP_DIR}"
while [ "$STAGE_ROOT" != "/" ] && [ "${STAGE_ROOT%/}" != "$STAGE_ROOT" ]; do
  STAGE_ROOT="${STAGE_ROOT%/}"
done
case "$STAGE_ROOT" in
  -*) STAGE_ROOT="./$STAGE_ROOT" ;;
esac
if [ -z "${TMPDIR:-}" ]; then
  STAGE_REFUSED=""
  if ! openwa_holds_links "$STAGE_ROOT"; then
    STAGE_REFUSED="cannot hold symbolic links"
  else
    for dir in "$SESSIONS_DIR" "$BAILEYS_DIR" "$MEDIA_DIR" "$PLUGIN_PACKAGES_DIR" "$PLUGIN_STATE_TARGET"; do
      [ -d "$dir" ] || continue
      case "$(cd "$STAGE_ROOT" && pwd -P)/" in
        "$(cd "$dir" && pwd -P)/"*) STAGE_REFUSED="is inside $dir, which is archived" ;;
      esac
    done
  fi
  if [ -n "$STAGE_REFUSED" ]; then
    log "WARN: staging in /tmp because BACKUP_DIR=$BACKUP_DIR $STAGE_REFUSED; set TMPDIR to stage elsewhere"
    STAGE_ROOT=/tmp
  fi
fi
STAGE="$(mktemp -d "${STAGE_ROOT%/}/openwa-stage.XXXXXX")"
# The archive is written under a name no restore, listing or retention glob matches and renamed once the
# min-content check passes: a tar that fails part way (the volume fills) must not leave a truncated
# archive that reads as the newest backup.
ARCHIVE="$BACKUP_DIR/openwa-backup-$TIMESTAMP.tar.gz"
ARCHIVE_PARTIAL="$ARCHIVE.partial"
trap 'rm -rf "$STAGE" "$ARCHIVE_PARTIAL"' EXIT

CONSISTENCY_WARNING="$STAGE/CONSISTENCY-WARNING"

# Marker file shipped INSIDE the archive so restore.sh can surface that the database snapshot was
# plain-copied without sqlite3 .backup and may be torn if the app was live.
record_consistency_warning() {
  if [ ! -f "$CONSISTENCY_WARNING" ]; then
    cat >"$CONSISTENCY_WARNING" <<'EOF'
This archive was produced WITHOUT sqlite3 .backup (the sqlite3 CLI was not found on the backup
host). The database file(s) listed below were plain-copied while the app may have been writing,
so the snapshot may be TORN (partially committed). Re-take the backup with sqlite3 installed, or
with OpenWA stopped cleanly, before relying on it for recovery.
EOF
  fi
  echo "plain-copied: $1" >>"$CONSISTENCY_WARNING"
}

ENGINE_STATE_NOTE="$STAGE/ENGINE-STATE-NOTE"

# Marker file shipped INSIDE the archive: engine auth state was copied while an engine may have been
# writing it. Separate from the database marker so restore.sh --strict does not refuse every online
# backup; a torn auth copy costs a re-pair, not data.
record_engine_state_note() {
  if [ ! -f "$ENGINE_STATE_NOTE" ]; then
    cat >"$ENGINE_STATE_NOTE" <<'EOF'
The engine authentication state listed below was copied while the app may have been writing it:
these directories are plain copies. This note does not cover the databases; a CONSISTENCY-WARNING
in the same archive does. If a restored session does not reconnect, pair it again, or re-take the
backup with the sessions (or the container) stopped.
EOF
  fi
  echo "$1" >>"$ENGINE_STATE_NOTE"
  log "WARN: engine auth state may have been written during the copy; a restore may need re-pairing: $1"
}

# copy_live_tree <src> <dest> [label] - cp -pRH, except that a file the app deleted or renamed while
# cp walked the tree (Chromium cache and LevelDB churn, the Baileys store's temp files and consumed
# keys, media retention and plugin storage writes) is a torn copy, not a failed backup. With a label
# the copy is engine auth state and goes in ENGINE-STATE-NOTE; without one it is only logged. Every
# other cp error stays fatal. cp runs in the C locale so the error text matched here is the one it
# prints, and grep reads a here-string: piped from printf, a grep -q that stops at the first fatal line
# breaks the pipe once the errors outgrow its buffer, and pipefail then reads a failure as benign.
copy_live_tree() {
  local err
  if ! err="$(LC_ALL=C cp -pRH "$1" "$2" 2>&1)"; then
    if grep -qv 'No such file or directory' <<<"$err"; then
      printf '%s\n' "$err" >&2
      exit 1
    fi
    if [ -n "${3:-}" ]; then
      record_engine_state_note "$3 (files changed during the copy)"
    else
      log "WARN: files under $1 changed during the copy"
    fi
  fi
}

# Resolve a SQLite database path through symlinks so backup_sqlite finds the real target's -wal
# sidecar even when MAIN_DATABASE_NAME / DATABASE_NAME is a symlink (SQLite writes <target>-wal
# beside the resolved file, not the link). Works even under a minimal PATH without node or readlink.
resolve_sqlite_target() {
  local cur="$1" dir base link hops=0
  if command -v node >/dev/null 2>&1; then
    node -e 'const fs = require("fs"); try { console.log(fs.realpathSync.native(process.argv[1])); } catch { console.log(process.argv[1]); }' "$cur"
    return
  fi
  while [ -L "$cur" ] && [ "$hops" -lt 40 ]; do
    dir="$(dirname "$cur")"
    if command -v readlink >/dev/null 2>&1; then
      link="$(readlink "$cur")"
    else
      # shellcheck disable=SC2012
      link="$(LC_ALL=C ls -ld -- "$cur" | sed -n 's/.* -> //p')"
    fi
    [ -z "$link" ] && break
    case "$link" in
      /*) cur="$link" ;;
      *) cur="$dir/$link" ;;
    esac
    hops=$((hops + 1))
  done
  dir="$(dirname "$cur")"
  base="${cur##*/}"
  if [ -d "$dir" ]; then
    dir="$(cd -P "$dir" && pwd -P)"
    printf '%s/%s\n' "${dir%/}" "$base"
  else
    printf '%s\n' "$cur"
  fi
}

# Online SQLite backup (consistent without stopping the app) when sqlite3 is present. A missing
# source database is FATAL: an archive without the configured databases is not a backup, and a
# silent skip is how an empty archive gets reported as "Backup complete".
backup_sqlite() {
  src="$1"
  dest="$2"
  if [ ! -f "$src" ]; then
    log "ERROR: database file not found: $src"
    log "       the app reads this exact path — check MAIN_DATABASE_NAME / DATABASE_NAME / cwd, or start the app first"
    exit 1
  fi
  if command -v sqlite3 >/dev/null 2>&1; then
    # Under the default WAL mode, the read transaction pins a consistent WAL snapshot without
    # blocking concurrent app writers and .backup captures committed frames from -wal into a
    # self-contained destination file. Under SQLITE_JOURNAL_MODE=DELETE (rollback-journal mode),
    # the read transaction lets the copy finish in one pass while waiting out locks up to the
    # 30 s busy timeout. -init /dev/null keeps the operator's sqlite3 rc file out of the run.
    # Escape \ and " for sqlite3's double-quoted dot-command argument so paths containing
    # spaces, single quotes, double quotes, or backslashes cannot break `.backup`.
    local escaped_dest="$dest"
    escaped_dest="${escaped_dest//\\/\\\\}"
    escaped_dest="${escaped_dest//\"/\\\"}"
    sqlite3 -init /dev/null -cmd ".timeout 30000" "$src" \
      "BEGIN" "SELECT count(*) FROM sqlite_master" ".backup \"$escaped_dest\"" "COMMIT" >/dev/null
  else
    local wal_found="" real_src=""
    if [ -s "$src-wal" ]; then
      wal_found="$src-wal"
    elif [ -L "$src" ]; then
      real_src="$(resolve_sqlite_target "$src")"
      if [ -n "$real_src" ] && [ -s "$real_src-wal" ]; then
        wal_found="$real_src-wal"
      fi
    fi
    if [ -n "$wal_found" ]; then
      log "ERROR: sqlite3 CLI is not installed and $wal_found is non-empty (uncheckpointed WAL data)"
      log "       plain-copying $src alone would silently drop committed transactions in the WAL."
      log "       Install sqlite3 (recommended for consistent online .backup) or stop OpenWA cleanly first so the WAL is checkpointed."
      exit 1
    fi
    log "WARN: sqlite3 not found; plain-copying live database $src (the snapshot may be torn)"
    cp "$src" "$dest"
    record_consistency_warning "$src"
  fi
}

# pg_schema_prelude <schema> [pgcrypto] - the SQL a schema-scoped dump starts with. Loaded into a database
# that already holds the schema (the one the dump came from), it moves that schema aside as
# <schema>_pre_restore_<time>, and drops pg_trgm and unaccent when they moved with it, and pgcrypto when the
# dump carries it, with what the copy hangs on them: its trigram index on pg_trgm, and the column defaults
# that call pgcrypto's gen_random_uuid() (PostgreSQL 12 and older). The dump can then create them in the
# schema again, where its own defaults call them by name. Not CASCADE: extensions are per database, so an
# object in another schema may use these, and it then fails the load, which changes nothing, rather than
# going with them. In an empty database it does nothing. The name was checked with openwa_pg_schema_valid,
# so it needs no quoting here.
pg_schema_prelude() {
  local extensions="'pg_trgm', 'unaccent'"
  if [ -n "${2:-}" ]; then
    extensions="$extensions, '$2'"
  fi
  cat <<EOF
-- Added by backup.sh: this dump holds schema $1 only. An existing $1 is moved aside before it loads.
DO \$openwa\$
DECLARE
  aside text := left('$1', 36) || '_pre_restore_' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISS');
  ext text;
  col record;
BEGIN
  IF to_regnamespace('$1') IS NOT NULL THEN
    EXECUTE format('ALTER SCHEMA %I RENAME TO %I', '$1', aside);
    FOR ext IN SELECT extname FROM pg_extension
      WHERE extname IN ($extensions) AND extnamespace = to_regnamespace(aside) LOOP
      IF ext = 'pg_trgm' THEN
        EXECUTE format('DROP INDEX IF EXISTS %I.%I', aside, 'idx_messages_body_trgm');
      ELSIF ext = 'pgcrypto' THEN
        FOR col IN SELECT DISTINCT c.relname, a.attname FROM pg_attrdef d
          JOIN pg_class c ON c.oid = d.adrelid AND c.relnamespace = to_regnamespace(aside)
          JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          JOIN pg_depend f ON f.classid = 'pg_attrdef'::regclass AND f.objid = d.oid
            AND f.refclassid = 'pg_proc'::regclass
          JOIN pg_depend m ON m.classid = 'pg_proc'::regclass AND m.objid = f.refobjid AND m.deptype = 'e'
            AND m.refclassid = 'pg_extension'::regclass
          JOIN pg_extension e ON e.oid = m.refobjid AND e.extname = 'pgcrypto' LOOP
          EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I DROP DEFAULT', aside, col.relname, col.attname);
        END LOOP;
      END IF;
      EXECUTE format('DROP EXTENSION %I', ext);
    END LOOP;
  END IF;
END
\$openwa\$;
EOF
}

# pg_dump_data <connection arguments...> - the data store's dump: the whole database for the public
# schema, else POSTGRES_SCHEMA alone (PG_DUMP_SCHEMA) behind its prelude, with the extensions the app's
# search index uses. plpgsql always matches, so the list never fails pg_dump where the others are absent.
# pgcrypto joins them only when it lives in that schema: on PostgreSQL 12 and older the migrations create
# it there, and the id defaults call its gen_random_uuid() by that schema's name. From 13 the function is
# core and the app never uses pgcrypto, so one in another schema stays out, and a load into an empty
# database does not need that schema. A schema-only probe over the same connection reads where it lives
# from pg_dump's CREATE EXTENSION line; a failed probe fails the backup.
# No comments: COMMENT ON EXTENSION needs the extension's owner even where CREATE EXTENSION IF NOT EXISTS
# skipped one that exists, and the app writes no comment of its own.
pg_dump_data() {
  if [ -z "$PG_DUMP_SCHEMA" ]; then
    pg_dump "$@"
    return
  fi
  # The scoped dump names its extensions with -e, which pg_dump has had since 14: an older client stops at
  # "unrecognized option" once the dump starts, so it is refused before anything is dumped. The version is read
  # with the dump's own arguments, which pg_dump ignores after --version: Debian's pg_wrapper picks the client by
  # them (the newest installed for -h, the local cluster's without). stdout is the dump, so messages go to stderr.
  local version major_re='\) ([0-9]+)'
  version="$(pg_dump --version "$@" 2>&1 || true)"
  if ! [[ "$version" =~ $major_re ]] || [ "${BASH_REMATCH[1]}" -lt 14 ]; then
    log "ERROR: POSTGRES_SCHEMA=$PG_DUMP_SCHEMA is dumped with pg_dump --extension, which needs pg_dump 14 or newer" >&2
    log "       (the image ships 17); this one reports: $version" >&2
    exit 1
  fi
  local probe extensions=(-e plpgsql -e pg_trgm -e unaccent) pgcrypto=""
  probe="$(pg_dump --schema-only -n "$PG_DUMP_SCHEMA" -e plpgsql -e pgcrypto "$@")"
  if grep -Eqx "CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA \"?$PG_DUMP_SCHEMA\"?;" <<<"$probe"; then
    pgcrypto=pgcrypto
    extensions+=(-e pgcrypto)
  fi
  pg_schema_prelude "$PG_DUMP_SCHEMA" "$pgcrypto"
  # The trigram index moves to the end. It is built as the table owner, its expression calls unaccent in this
  # schema, and when another role owns the schema pg_dump grants that owner USAGE on it only in its closing ACL
  # pass, so in pg_dump's place the index stopped every load with "permission denied for schema". pg_dump writes
  # it on one line, the name quoted only when it is a keyword. pipefail keeps a failed pg_dump fatal.
  pg_dump -n "$PG_DUMP_SCHEMA" --no-comments "${extensions[@]}" "$@" | awk -v s="$PG_DUMP_SCHEMA" '
    index($0, "CREATE INDEX idx_messages_body_trgm ON " s ".messages USING gin ") == 1 ||
      index($0, "CREATE INDEX idx_messages_body_trgm ON \"" s "\".messages USING gin ") == 1 { held = $0; next }
    { print }
    END { if (held != "") print held }'
}

# Members the finished archive MUST contain (relative tar paths). A run that cannot stage any of
# them has already failed hard above; the post-archive min-content check below is the last gate
# against shipping an archive that would "restore" into a fresh-empty install.
REQUIRED_MEMBERS=()

if [ "$MAIN_DATABASE_TYPE" = "postgres" ]; then
  if [ "$DATABASE_TYPE" = "postgres" ]; then
    PG_URL="$(openwa_resolve DATABASE_URL '')"
    MAIN_PG_HOST="$(openwa_resolve MAIN_DATABASE_HOST '')"
    MAIN_PG_PORT="$(openwa_resolve MAIN_DATABASE_PORT '')"
    MAIN_PG_NAME="$(openwa_resolve MAIN_DATABASE_NAME '')"
    MAIN_PG_SCHEMA="$(openwa_resolve MAIN_DATABASE_SCHEMA '')"
    DATA_PG_SCHEMA="$(openwa_resolve POSTGRES_SCHEMA public)"
    MAIN_PG_SEPARATE=0
    if [ -n "$PG_URL" ]; then
      # Preserve the DATABASE_URL contract: do not read DATABASE_HOST/PORT/NAME when DATABASE_URL is set.
      if [ -n "$MAIN_PG_HOST" ] || [ -n "$MAIN_PG_PORT" ] || [ -n "$MAIN_PG_NAME" ]; then
        MAIN_PG_SEPARATE=1
      fi
    else
      DATA_PG_HOST="$(openwa_resolve DATABASE_HOST localhost)"
      DATA_PG_PORT="$(openwa_resolve DATABASE_PORT 5432)"
      DATA_PG_NAME="$(openwa_resolve DATABASE_NAME openwa)"
      if { [ -n "$MAIN_PG_HOST" ] && [ "$MAIN_PG_HOST" != "$DATA_PG_HOST" ]; } ||
        { [ -n "$MAIN_PG_PORT" ] && [ "$MAIN_PG_PORT" != "$DATA_PG_PORT" ]; } ||
        { [ -n "$MAIN_PG_NAME" ] && [ "$MAIN_PG_NAME" != "$DATA_PG_NAME" ]; }; then
        MAIN_PG_SEPARATE=1
      fi
    fi
    # pg_dump without --schema dumps all schemas when POSTGRES_SCHEMA=public, so a distinct
    # MAIN_DATABASE_SCHEMA is only omitted when POSTGRES_SCHEMA scopes the dump to a non-public schema.
    if [ "$DATA_PG_SCHEMA" != "public" ] && [ -n "$MAIN_PG_SCHEMA" ] && [ "$MAIN_PG_SCHEMA" != "$DATA_PG_SCHEMA" ]; then
      MAIN_PG_SEPARATE=1
    fi
    if [ "$MAIN_PG_SEPARATE" -eq 1 ]; then
      if [ "$ALLOW_PARTIAL" -eq 1 ]; then
        log "WARN: MAIN_DATABASE_TYPE=postgres targets a separate PostgreSQL host/database/schema from DATABASE_*; skipping main.sqlite because partial backups are allowed, dump the main PostgreSQL target separately"
      else
        log "ERROR: MAIN_DATABASE_TYPE=postgres targets a separate PostgreSQL host/database/schema from DATABASE_*; this archive would omit auth/audit/plugin main state"
        log "       dump the main PostgreSQL target separately, or re-run with --allow-partial (or OPENWA_BACKUP_ALLOW_PARTIAL=1) to create a partial archive"
        exit 1
      fi
    else
      log "Auth/audit/plugin main store shares PostgreSQL with the data store (MAIN_DATABASE_TYPE=postgres); captured by pg_dump, skipping main.sqlite"
    fi
  else
    if [ "$ALLOW_PARTIAL" -eq 1 ]; then
      log "WARN: MAIN_DATABASE_TYPE=postgres while DATABASE_TYPE=$DATABASE_TYPE; skipping main.sqlite because partial backups are allowed, dump the main PostgreSQL database separately"
    else
      log "ERROR: MAIN_DATABASE_TYPE=postgres while DATABASE_TYPE=$DATABASE_TYPE; this archive would omit auth/audit/plugin main state"
      log "       dump the main PostgreSQL database separately, or re-run with --allow-partial (or OPENWA_BACKUP_ALLOW_PARTIAL=1) to create a partial archive"
      exit 1
    fi
  fi
else
  REQUIRED_MEMBERS+=("./main.sqlite")
  log "Backing up auth/audit DB ($MAIN_DB) - the API-key + audit store"
  backup_sqlite "$MAIN_DB" "$STAGE/main.sqlite"
fi

if [ "$DATABASE_TYPE" = "postgres" ]; then
  log "Backing up data store via pg_dump"
  if ! command -v pg_dump >/dev/null 2>&1; then
    log "ERROR: DATABASE_TYPE=postgres but pg_dump is not installed"
    exit 1
  fi
  # The app keeps its tables, ledger and search_path in POSTGRES_SCHEMA. A schema other than public may
  # share its database with other applications, whose schemas this role need not be able to read, so it
  # is dumped alone, and database.schema names it for restore.sh. public keeps the whole-database dump.
  PG_SCHEMA="$(openwa_resolve POSTGRES_SCHEMA public)"
  PG_DUMP_SCHEMA=""
  if [ "$PG_SCHEMA" != public ]; then
    if ! openwa_pg_schema_valid "$PG_SCHEMA"; then
      log "ERROR: POSTGRES_SCHEMA=$PG_SCHEMA is not a schema name the app accepts: a lower-case letter or underscore,"
      log "       then lower-case letters, digits or underscores, at most 63 characters, not starting with pg_"
      exit 1
    fi
    PG_DUMP_SCHEMA="$PG_SCHEMA"
  fi
  # libpq defaults to sslmode=prefer, which falls back to plaintext and accepts any certificate, so
  # the dump sent the database password past the TLS check the app makes. Apply the app's check:
  # verify the server against the CA roots Node trusts (the image has no system CA store), or only
  # encrypt when DATABASE_SSL_REJECT_UNAUTHORIZED=false. An operator's PGSSLMODE or PGSSLROOTCERT wins.
  # Each key is resolved on its own line, where set -e stops the run on a line the scripts cannot
  # parse; inside a `[` test that failure would be ignored and pg_dump would connect as if the line
  # were absent.
  PG_SSL=false
  if [ -z "${PGSSLMODE:-}" ]; then
    PG_SSL="$(openwa_resolve DATABASE_SSL false)"
  fi
  if [ "$PG_SSL" = true ]; then
    PG_SSL_REJECT="$(openwa_resolve DATABASE_SSL_REJECT_UNAUTHORIZED true)"
    if [ "$PG_SSL_REJECT" = false ]; then
      export PGSSLMODE=require
    else
      if [ -z "${PGSSLROOTCERT:-}" ] && command -v node >/dev/null 2>&1; then
        PG_ROOT_CERTS="$(mktemp)"
        trap 'rm -rf "$STAGE" "$ARCHIVE_PARTIAL" "$PG_ROOT_CERTS"' EXIT
        # Before Node 22.15 there is no getCACertificates, and rootCertificates holds only the bundled
        # roots, so NODE_EXTRA_CA_CERTS is added from its file. An unreadable file is skipped, as Node
        # itself skips it after the warning it prints at startup.
        node -e 'const tls = require("tls");
          let certs = tls.getCACertificates ? tls.getCACertificates("default") : tls.rootCertificates;
          if (!tls.getCACertificates && process.env.NODE_EXTRA_CA_CERTS) {
            try { certs = certs.concat(require("fs").readFileSync(process.env.NODE_EXTRA_CA_CERTS, "utf8")); } catch {}
          }
          console.log(certs.join("\n"))' \
          >"$PG_ROOT_CERTS"
      elif [ -z "${PGSSLROOTCERT:-}" ]; then
        log "node not found: verifying the server against the system CA store (sslrootcert=system," \
          "libpq 16+); set PGSSLROOTCERT to a CA file if pg_dump cannot use it"
      fi
      export PGSSLMODE=verify-full PGSSLROOTCERT="${PGSSLROOTCERT:-${PG_ROOT_CERTS:-system}}"
    fi
  fi
  DATABASE_URL_RESOLVED="$(openwa_resolve DATABASE_URL '')"
  if [ -n "$DATABASE_URL_RESOLVED" ]; then
    pg_dump_data "$DATABASE_URL_RESOLVED" >"$STAGE/database.sql"
  else
    # Same layered resolution as the paths above: a dashboard-provisioned Postgres keeps its
    # connection details in <data dir>/.env.generated, never in the operator's shell. Each is
    # resolved on its own line, where set -e stops the run on a value the scripts cannot read; inside
    # the pg_dump arguments that failure would be ignored and the default dumped instead.
    PG_PASSWORD="$(openwa_resolve DATABASE_PASSWORD '')"
    PG_HOST="$(openwa_resolve DATABASE_HOST localhost)"
    PG_PORT="$(openwa_resolve DATABASE_PORT 5432)"
    PG_USER="$(openwa_resolve DATABASE_USERNAME openwa)"
    PG_NAME="$(openwa_resolve DATABASE_NAME openwa)"
    PGPASSWORD="$PG_PASSWORD" pg_dump_data -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" "$PG_NAME" >"$STAGE/database.sql"
  fi
  REQUIRED_MEMBERS+=("./database.sql")
  if [ -n "$PG_DUMP_SCHEMA" ]; then
    printf '%s\n' "$PG_DUMP_SCHEMA" >"$STAGE/database.schema"
    REQUIRED_MEMBERS+=("./database.schema")
  fi
else
  log "Backing up data store ($DATA_DB)"
  backup_sqlite "$DATA_DB" "$STAGE/openwa.sqlite"
  REQUIRED_MEMBERS+=("./openwa.sqlite")
fi

# The state directories below are copied with -H: a directory an operator moved to another disk and
# linked back is archived by its content. Without it the archive held only the link, with no data.
if [ -d "$SESSIONS_DIR" ]; then
  log "Backing up whatsapp-web.js sessions"
  copy_live_tree "$SESSIONS_DIR" "$STAGE/sessions" sessions/
  # Chromium holds a SingletonLock (a symlink, so not `-e`) in every profile it has open. A browser
  # killed outright (force-kill, a stop that timed out) leaves its lock behind until the next launch
  # or container start clears it, so a lock here means the profile is open or was last hard-killed.
  OPEN_PROFILES="$({
    find -H "$SESSIONS_DIR" -mindepth 2 -maxdepth 2 -name SingletonLock -exec dirname {} \; 2>/dev/null || true
  } | sed 's|.*/||' | sort | tr '\n' ' ')"
  if [ -n "$OPEN_PROFILES" ]; then
    record_engine_state_note "sessions/ (whatsapp-web.js profiles holding a Chromium SingletonLock, open or left by a killed browser: ${OPEN_PROFILES% })"
  fi
else
  log "WARN: $SESSIONS_DIR not found — skipping sessions"
fi

if [ -d "$BAILEYS_DIR" ]; then
  log "Backing up Baileys authentication state"
  copy_live_tree "$BAILEYS_DIR" "$STAGE/baileys" baileys/
  # Baileys rewrites creds.json and its key files during normal traffic and leaves no sign of being
  # live, so any session's state counts, stopped or not.
  if [ -n "$(find -H "$BAILEYS_DIR" -mindepth 1 -maxdepth 1 -type d -print -quit)" ]; then
    record_engine_state_note "baileys/ (recorded whenever Baileys state exists; it cannot show whether it was live)"
  fi
# The warning is advisory, so an ENGINE_TYPE line the scripts cannot parse skips it instead of the backup,
# and its error is reported as a warning. A failed lookup prints nothing on stdout and a successful one
# nothing on stderr, so both share the substitution.
elif ! ENGINE_TYPE_RESOLVED="$(openwa_resolve ENGINE_TYPE '' 2>&1)"; then
  sed -e 's/^\[config\] ERROR: /[config] WARN: /' -e 's/^\[config\]        /[config]       /' <<<"$ENGINE_TYPE_RESOLVED" >&2
  log "WARN: ENGINE_TYPE could not be read (see above); skipping only the check for missing Baileys state"
elif [ "$ENGINE_TYPE_RESOLVED" = "baileys" ]; then
  log "WARN: ENGINE_TYPE=baileys but $BAILEYS_DIR was not found — restored sessions will require pairing"
fi

if [ -d "$MEDIA_DIR" ]; then
  log "Backing up local media"
  copy_live_tree "$MEDIA_DIR" "$STAGE/media"
else
  log "WARN: $MEDIA_DIR not found; skipping local media"
fi

if [ -d "$PLUGIN_PACKAGES_DIR" ]; then
  log "Backing up installed plugin packages"
  copy_live_tree "$PLUGIN_PACKAGES_DIR" "$STAGE/plugin-packages"
fi

# With PLUGINS_DIR unset the app also loads packages from ./plugins, its default up to 0.12.1 (see
# plugin-package-scanner.ts). The archive does not carry that directory, so say so.
if [ -z "$(openwa_resolve PLUGINS_DIR '')" ] &&
  [ -n "$(find -H ./plugins -mindepth 2 -maxdepth 2 -name manifest.json ! -path './plugins/.*' 2>/dev/null)" ]; then
  log "WARN: ./plugins holds plugin packages the app still loads, and this archive does not carry them;"
  log "      move them into $PLUGIN_PACKAGES_DIR, or set PLUGINS_DIR=./plugins, and back up again"
fi

if [ -d "$PLUGIN_STATE_TARGET" ]; then
  log "Backing up plugin registry and persisted state"
  copy_live_tree "$PLUGIN_STATE_TARGET" "$STAGE/plugin-state"
fi

if [ -f "$GENERATED_ENV" ]; then
  log "Backing up dashboard-generated configuration"
  cp -p "$GENERATED_ENV" "$STAGE/.env.generated"
fi

if [ -f "$ADMIN_KEY_FILE" ]; then
  log "Backing up plaintext admin key"
  cp -p "$ADMIN_KEY_FILE" "$STAGE/.api-key"
fi

tar -czf "$ARCHIVE_PARTIAL" -C "$STAGE" .

ARCHIVE_LIST="$(tar -tzf "$ARCHIVE_PARTIAL")"

# Min-content check on the finished archive: every configured database must be present. If not,
# delete the defective archive and fail — leaving it on disk invites a restore into a fresh-empty
# install (new API keys, new master key) reported as success. grep reads a here-string, not a pipe: a
# grep -q that matches early stops reading, and on a listing larger than the pipe buffer the broken pipe
# made pipefail report a member that is there as missing.
MISSING_MEMBERS=""
for member in "${REQUIRED_MEMBERS[@]}"; do
  if ! grep -qxF "$member" <<<"$ARCHIVE_LIST"; then
    MISSING_MEMBERS="$MISSING_MEMBERS $member"
  fi
done
if [ -n "$MISSING_MEMBERS" ]; then
  log "ERROR: archive failed the min-content check — missing required member(s):$MISSING_MEMBERS"
  rm -f "$ARCHIVE_PARTIAL"
  exit 1
fi
mv "$ARCHIVE_PARTIAL" "$ARCHIVE"

log "Backup complete: $ARCHIVE"
log "SECURITY: this archive can contain database passwords, plugin secrets, and an admin API key; restrict and encrypt it"
log "Contents:"
printf '%s\n' "$ARCHIVE_LIST" | sed 's/^/[backup]   /'
