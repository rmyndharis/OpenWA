#!/bin/bash
# OpenWA: built-in PostgreSQL database and schema init.
#
# Mounted at /docker-entrypoint-initdb.d/01-create-schema.sh by docker-compose.yml, so the
# official postgres image runs it ONCE on first initialization (before any app migration).
# It creates:
#   1. The configured POSTGRES_SCHEMA in POSTGRES_DB (when DATABASE_TYPE is postgres or unset)
#      and sets POSTGRES_DB's default search_path, so the built-in container works zero-config
#      with a custom schema.
#   2. When MAIN_DATABASE_TYPE=postgres, the configured MAIN_DATABASE_NAME (if distinct from
#      POSTGRES_DB, including split-DB setups where DATABASE_TYPE=sqlite left POSTGRES_DB as a
#      file path) and MAIN_DATABASE_SCHEMA (falling back to POSTGRES_SCHEMA, ignored if 'public').
#
# No-op when only the default 'public' schema on POSTGRES_DB is needed.
#
# Limitation: the postgres image only runs docker-entrypoint-initdb.d scripts on FIRST init.
# An existing postgres-data volume will NOT re-run this script. To adopt a custom database or
# schema on an already-initialized volume, create it manually once (e.g. `CREATE SCHEMA openwa;`)
# and configure POSTGRES_SCHEMA / MAIN_DATABASE_NAME / MAIN_DATABASE_SCHEMA on openwa-api.
set -euo pipefail

trim() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  printf '%s' "$v"
}

# The schema value is used in CREATE SCHEMA / SET search_path below, so apply the same boot-time
# validation the app does (src/config/env.validation.ts): a plain, non-reserved lower-case
# Postgres identifier. Lower case only: the app sets an unquoted search_path, which Postgres
# folds to lower case.
identifier_re='^[a-z_][a-z0-9_]{0,62}$'
validate_schema() {
  local schema_val="$1"
  local var_name="$2"
  if ! [[ "$schema_val" =~ $identifier_re ]]; then
    echo "postgres-init-schema: ERROR: ${var_name} must be a valid lower-case Postgres identifier (a lower-case letter or underscore, then lower-case letters/digits/underscores, max 63 chars; got '${schema_val}')." >&2
    exit 1
  fi
  case "$schema_val" in
    pg_*)
      echo "postgres-init-schema: ERROR: ${var_name} must not use the reserved \"pg_\" prefix (got '${schema_val}')." >&2
      exit 1
      ;;
  esac
}

ensure_schema() {
  local target_db="$1"
  local target_schema="$2"
  local set_default_path="$3"
  local var_name="$4"

  if [ -z "$target_schema" ] || [ "$target_schema" = "public" ]; then
    return 0
  fi
  validate_schema "$target_schema" "$var_name"

  # The postgres image exports POSTGRES_USER + POSTGRES_DB for docker-entrypoint-initdb.d
  # scripts; connect as the provisioning role (superuser for the fresh cluster). AUTHORIZATION
  # grants ownership so the app role can create tables.
  if [ "$set_default_path" = "true" ]; then
    echo "postgres-init-schema: creating schema '${target_schema}' in '${target_db}' and setting default search_path."
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$target_db" \
      -v schema="$target_schema" -v owner="$POSTGRES_USER" -v db="$target_db" <<'SQL'
CREATE SCHEMA IF NOT EXISTS :"schema" AUTHORIZATION :"owner";
ALTER DATABASE :"db" SET search_path TO :"schema", public;
SQL
  else
    echo "postgres-init-schema: creating schema '${target_schema}' in '${target_db}'."
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$target_db" \
      -v schema="$target_schema" -v owner="$POSTGRES_USER" <<'SQL'
CREATE SCHEMA IF NOT EXISTS :"schema" AUTHORIZATION :"owner";
SQL
  fi
}

ensure_database() {
  local target_db="$1"
  case "$target_db" in
    *$'\n'* | *$'\r'*)
      echo "postgres-init-schema: ERROR: MAIN_DATABASE_NAME must not contain line breaks." >&2
      exit 1
      ;;
  esac
  local exists
  exists="$(psql -v ON_ERROR_STOP=1 -Atq --username "$POSTGRES_USER" --dbname postgres \
    -v db="$target_db" <<'SQL'
SELECT 1 FROM pg_database WHERE datname = :'db';
SQL
)"
  if [ "$exists" != "1" ]; then
    echo "postgres-init-schema: creating database '${target_db}'."
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
      -v db="$target_db" -v owner="$POSTGRES_USER" <<'SQL'
CREATE DATABASE :"db" OWNER :"owner";
SQL
  fi
}

data_type="$(trim "${DATABASE_TYPE:-}")"
main_type="$(trim "${MAIN_DATABASE_TYPE:-}")"
data_uses_pg="false"
if [ -z "$data_type" ] || [ "$data_type" = "postgres" ]; then
  data_uses_pg="true"
fi

data_schema="$(trim "${POSTGRES_SCHEMA:-public}")"
if [ -z "$data_schema" ]; then
  data_schema="public"
fi

did_work="false"

if [ "$data_uses_pg" = "true" ] && [ "$data_schema" != "public" ]; then
  ensure_schema "$POSTGRES_DB" "$data_schema" "true" "POSTGRES_SCHEMA"
  did_work="true"
fi

if [ "$main_type" = "postgres" ]; then
  main_db="$(trim "${MAIN_DATABASE_NAME:-}")"
  if [ -z "$main_db" ]; then
    if [ "$data_uses_pg" = "true" ]; then
      main_db="$POSTGRES_DB"
    else
      main_db="openwa"
    fi
  fi

  main_schema_raw="$(trim "${MAIN_DATABASE_SCHEMA:-}")"
  if [ -n "$main_schema_raw" ]; then
    main_schema="$main_schema_raw"
    main_schema_var="MAIN_DATABASE_SCHEMA"
  else
    main_schema="$data_schema"
    main_schema_var="POSTGRES_SCHEMA"
  fi

  if [ "$main_db" != "$POSTGRES_DB" ]; then
    ensure_database "$main_db"
    did_work="true"
  fi

  if [ "$main_schema" != "public" ]; then
    if [ "$data_uses_pg" = "true" ] && [ "$main_db" = "$POSTGRES_DB" ]; then
      if [ "$main_schema" != "$data_schema" ]; then
        # Shared with the data database: create the main schema without overriding the data
        # database's default search_path (the main connection sets search_path per session).
        ensure_schema "$main_db" "$main_schema" "false" "$main_schema_var"
        did_work="true"
      fi
    else
      ensure_schema "$main_db" "$main_schema" "true" "$main_schema_var"
      did_work="true"
    fi
  fi
fi

if [ "$did_work" = "false" ]; then
  echo "postgres-init-schema: POSTGRES_SCHEMA is '${data_schema}' (default) and no separate main Postgres database/schema is configured: nothing to do."
else
  echo "postgres-init-schema: done."
fi
