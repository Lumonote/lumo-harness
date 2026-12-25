-- This channel is distinct from personal answers and cannot grant tool permissions.
ALTER TABLE governance_task_questions
 ADD COLUMN IF NOT EXISTS executor_kind TEXT NOT NULL DEFAULT 'human' CHECK (executor_kind IN ('human','runtime')),
 ADD COLUMN IF NOT EXISTS session_ref TEXT NOT NULL DEFAULT '',
 ADD COLUMN IF NOT EXISTS instance_id TEXT NOT NULL DEFAULT '',
 ADD COLUMN IF NOT EXISTS claim_id TEXT NOT NULL DEFAULT '',
 ADD COLUMN IF NOT EXISTS answer_sha256 TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS governance_runtime_question_run ON governance_task_questions(realm,run_id)
 WHERE executor_kind='runtime';

-- User and runtime operation IDs have independent namespaces. Never store
-- transport credentials, question tokens or answer text in the receipt log.
CREATE TABLE IF NOT EXISTS governance_runtime_question_operations (
 realm TEXT NOT NULL,
 run_id TEXT NOT NULL REFERENCES governance_task_runs(id) ON DELETE CASCADE,
 operation_id TEXT NOT NULL,
 request_hash TEXT NOT NULL,
 question_id TEXT NOT NULL,
 action TEXT NOT NULL CHECK (action IN ('ask','claim','consume','resume','cancel')),
 revision BIGINT NOT NULL,
 status TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (realm,run_id,operation_id),
 UNIQUE (realm,question_id,revision),
 FOREIGN KEY (realm,question_id) REFERENCES governance_task_questions(realm,id) ON DELETE CASCADE
);
