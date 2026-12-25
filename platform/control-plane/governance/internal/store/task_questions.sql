-- One ordinary clarification is bound to one execution, never to a future retry.
CREATE TABLE IF NOT EXISTS governance_task_questions (
 realm TEXT NOT NULL,
 id TEXT NOT NULL DEFAULT gen_random_uuid()::text,
 task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id) ON DELETE CASCADE,
 run_id TEXT NOT NULL REFERENCES governance_task_runs(id) ON DELETE CASCADE,
 attempt INTEGER NOT NULL CHECK (attempt>0),
 worker_id TEXT NOT NULL,
 node_id TEXT NOT NULL,
 asked_by TEXT NOT NULL,
 answerer TEXT NOT NULL,
 offered_to TEXT NOT NULL DEFAULT '',
 prompt TEXT NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 4000),
 answer TEXT NOT NULL DEFAULT '' CHECK (char_length(answer)<=4000),
 revision BIGINT NOT NULL DEFAULT 1 CHECK (revision>0),
 status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','claimed','consumed','resumed','cancelled')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 answered_at TIMESTAMPTZ,
 PRIMARY KEY (realm,id),
 CHECK ((status IN ('open','cancelled'))=(answer='') AND (status IN ('open','cancelled'))=(answered_at IS NULL)),
 CHECK (offered_to='' OR status='open')
);
CREATE INDEX IF NOT EXISTS governance_questions_task ON governance_task_questions(realm,task_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS governance_questions_asker ON governance_task_questions(realm,asked_by,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS governance_questions_owner ON governance_task_questions(realm,answerer,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS governance_questions_offer ON governance_task_questions(realm,offered_to,created_at DESC,id DESC) WHERE offered_to<>'';
CREATE INDEX IF NOT EXISTS governance_questions_pending ON governance_task_questions(answered_at,run_id) WHERE status IN ('answered','claimed');

-- Append-only per-user receipts contain no question or answer text.
CREATE TABLE IF NOT EXISTS governance_task_question_operations (
 realm TEXT NOT NULL,
 actor TEXT NOT NULL,
 operation_id TEXT NOT NULL,
 request_hash TEXT NOT NULL,
 question_id TEXT NOT NULL,
 action TEXT NOT NULL,
 revision BIGINT NOT NULL,
 status TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (realm,actor,operation_id),
 UNIQUE (realm,question_id,revision),
 FOREIGN KEY (realm,question_id) REFERENCES governance_task_questions(realm,id) ON DELETE CASCADE
);
