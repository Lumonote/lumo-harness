#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
script_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
psql_cmd=(psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f -)
# Serialize table creation as well as each check/apply/record operation. psql
# substitutes :'version' in script input, but not in a SQL string passed to -c.
"${psql_cmd[@]}" <<'SQL'
SELECT pg_advisory_xact_lock(hashtextextended('lumo_schema_migrations', 0));
CREATE TABLE IF NOT EXISTS lumo_schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
SQL
for migration in "$script_dir"/migrations/*.sql; do
  version="$(basename "$migration" .sql)"
  "${psql_cmd[@]}" -v version="$version" -v migration="$migration" <<'SQL'
SELECT pg_advisory_xact_lock(hashtextextended('lumo_schema_migrations', 0));
SELECT NOT EXISTS (SELECT 1 FROM lumo_schema_migrations WHERE version = :'version') AS pending \gset
\if :pending
\i :migration
INSERT INTO lumo_schema_migrations(version) VALUES (:'version');
\endif
SQL
done
