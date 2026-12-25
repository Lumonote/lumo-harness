CREATE TABLE IF NOT EXISTS governance_project_plans (
 id TEXT PRIMARY KEY, realm TEXT NOT NULL, project_id TEXT NOT NULL, owner_id TEXT NOT NULL,
 room_id TEXT NOT NULL, source_id TEXT NOT NULL, rev BIGINT NOT NULL DEFAULT 1,
 active BOOLEAN NOT NULL DEFAULT false, spec JSONB NOT NULL, issues JSONB NOT NULL DEFAULT '{}',
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), check_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(realm,project_id,owner_id,room_id,source_id)
);
CREATE INDEX IF NOT EXISTS governance_plans_due ON governance_project_plans(check_at) WHERE active;
CREATE INDEX IF NOT EXISTS governance_plans_project ON governance_project_plans(realm,project_id,updated_at DESC,id);
CREATE TABLE IF NOT EXISTS governance_plan_history (
 plan_id TEXT NOT NULL REFERENCES governance_project_plans(id), rev BIGINT NOT NULL,
 spec JSONB NOT NULL, author TEXT NOT NULL, reason TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(plan_id,rev)
);
CREATE TABLE IF NOT EXISTS governance_plan_bindings (
 plan_id TEXT NOT NULL REFERENCES governance_project_plans(id), node_id TEXT NOT NULL,
 rev BIGINT NOT NULL, task_id TEXT NOT NULL UNIQUE REFERENCES governance_delegation_tasks(id),
 PRIMARY KEY(plan_id,node_id), FOREIGN KEY(plan_id,rev) REFERENCES governance_plan_history(plan_id,rev)
);
CREATE INDEX IF NOT EXISTS governance_task_project_page ON governance_delegation_tasks(realm,project_id,created_at DESC,id DESC);
ALTER TABLE governance_project_plans ADD COLUMN IF NOT EXISTS pending JSONB;
ALTER TABLE governance_plan_bindings ADD COLUMN IF NOT EXISTS inputs JSONB NOT NULL DEFAULT '[]';
CREATE TABLE IF NOT EXISTS governance_plan_defaults (
 realm TEXT NOT NULL, project_id TEXT NOT NULL, rev BIGINT NOT NULL,
 worker TEXT NOT NULL, reviewer TEXT NOT NULL, reminder_hours INTEGER NOT NULL CHECK (reminder_hours BETWEEN 1 AND 720),
 updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(realm,project_id)
);
