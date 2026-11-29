#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
script_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "CREATE TABLE IF NOT EXISTS lumo_schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
for migration in "$script_dir"/migrations/*.sql; do
  version="$(basename "$migration" .sql)"
  applied="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v version="$version" -tAc "SELECT 1 FROM lumo_schema_migrations WHERE version = :'version'")"
  if [ "$applied" = "1" ]; then continue; fi
  {
    cat "$migration"
    printf "\nINSERT INTO lumo_schema_migrations(version) VALUES (:'version') ON CONFLICT DO NOTHING;\n"
  } | psql "$DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 -v version="$version"
done
