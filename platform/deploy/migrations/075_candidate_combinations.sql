ALTER TABLE governance_candidate_policies
 ADD COLUMN IF NOT EXISTS candidate_kind TEXT NOT NULL DEFAULT 'push'
   CHECK (candidate_kind IN ('push','merge_group')),
 ADD COLUMN IF NOT EXISTS peer_repository_ids TEXT[] NOT NULL DEFAULT '{}'
   CHECK (cardinality(peer_repository_ids)<=3 AND array_position(peer_repository_ids,NULL) IS NULL);

CREATE TABLE IF NOT EXISTS governance_candidate_combination_history (
 evidence_ref TEXT PRIMARY KEY CHECK (evidence_ref ~ '^[a-f0-9]{64}$'),
 realm TEXT NOT NULL,
 project_id TEXT NOT NULL,
 task_id TEXT NOT NULL,
 run_id TEXT NOT NULL,
 observed_at TIMESTAMPTZ NOT NULL,
 snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot)='object')
);
CREATE INDEX IF NOT EXISTS governance_candidate_combination_history_task
 ON governance_candidate_combination_history(realm,project_id,task_id,observed_at DESC);
