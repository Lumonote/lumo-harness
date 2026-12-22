CREATE TABLE IF NOT EXISTS governance_candidate_policies (
 revision BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 realm TEXT NOT NULL CHECK (realm<>''),
 project_id TEXT NOT NULL CHECK (project_id<>''),
 repository TEXT NOT NULL CHECK (repository ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
 repository_id TEXT NOT NULL CHECK (repository_id ~ '^[1-9][0-9]{0,19}$'),
 connector_id TEXT NOT NULL CHECK (connector_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
 connector_version INTEGER NOT NULL CHECK (connector_version>0),
 workflow_id TEXT NOT NULL CHECK (workflow_id ~ '^[1-9][0-9]{0,19}$'),
 required_jobs TEXT[] NOT NULL CHECK (cardinality(required_jobs) BETWEEN 1 AND 32 AND array_position(required_jobs,NULL) IS NULL),
 enforce BOOLEAN NOT NULL DEFAULT false,
 issued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS governance_candidate_policy_lookup
 ON governance_candidate_policies(realm, project_id, lower(repository), revision DESC);
