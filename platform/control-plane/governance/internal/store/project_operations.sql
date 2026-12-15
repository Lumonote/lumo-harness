-- A task's latest attempt and checkpoint move in the same transaction as the
-- source append. Keep references, never a second copy of progress text.
CREATE TABLE IF NOT EXISTS governance_progress_heads (
 realm TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id) ON DELETE CASCADE,
 run_id TEXT NOT NULL REFERENCES governance_task_runs(id) ON DELETE CASCADE,
 attempt INTEGER NOT NULL, revision BIGINT, PRIMARY KEY(realm,task_id)
);
CREATE OR REPLACE FUNCTION governance_update_progress_head() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='governance_task_runs' THEN
  INSERT INTO governance_progress_heads AS h(realm,task_id,run_id,attempt)
  VALUES(NEW.realm,NEW.task_id,NEW.id,NEW.attempt)
  ON CONFLICT(realm,task_id) DO UPDATE SET run_id=excluded.run_id,attempt=excluded.attempt,revision=NULL
  WHERE h.attempt<excluded.attempt;
 ELSE
  UPDATE governance_progress_heads SET revision=NEW.revision
  WHERE realm=NEW.realm AND task_id=NEW.task_id AND run_id=NEW.run_id AND coalesce(revision,0)<NEW.revision;
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER governance_run_head AFTER INSERT ON governance_task_runs
 FOR EACH ROW EXECUTE FUNCTION governance_update_progress_head();
CREATE OR REPLACE TRIGGER governance_checkpoint_head AFTER INSERT ON governance_task_progress
 FOR EACH ROW EXECUTE FUNCTION governance_update_progress_head();
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM governance_progress_heads) THEN
  INSERT INTO governance_progress_heads(realm,task_id,run_id,attempt,revision)
  SELECT r.realm,r.task_id,r.id,r.attempt,(SELECT max(revision) FROM governance_task_progress p
    WHERE p.realm=r.realm AND p.task_id=r.task_id AND p.run_id=r.id)
  FROM (SELECT DISTINCT ON(realm,task_id) realm,task_id,id,attempt FROM governance_task_runs ORDER BY realm,task_id,attempt DESC) r
  ON CONFLICT DO NOTHING;
 END IF;
END $$;

CREATE TABLE IF NOT EXISTS governance_plan_reservations (
 realm TEXT NOT NULL, worker_id TEXT NOT NULL, plan_id TEXT NOT NULL REFERENCES governance_project_plans(id) ON DELETE CASCADE,
 node_id TEXT NOT NULL, rev BIGINT NOT NULL, token TEXT NOT NULL UNIQUE,
 expires_at TIMESTAMPTZ NOT NULL, PRIMARY KEY(plan_id,node_id)
);
CREATE INDEX IF NOT EXISTS governance_reservation_worker ON governance_plan_reservations(realm,worker_id,expires_at);
CREATE INDEX IF NOT EXISTS governance_plan_worker_load ON governance_delegation_tasks
 (realm,(coalesce(nullif(assignee_worker_id,''),'user:'||assignee_user_id))) WHERE state IN ('ASSIGNED','QUEUED','RUNNING','CANCELLING');

CREATE TABLE IF NOT EXISTS governance_project_watch (
 realm TEXT NOT NULL, project_id TEXT NOT NULL, rev BIGINT NOT NULL, settings JSONB NOT NULL, updated_by TEXT NOT NULL,
 changed_at TIMESTAMPTZ NOT NULL DEFAULT now(), checked_at TIMESTAMPTZ, next_at TIMESTAMPTZ, failed_at TIMESTAMPTZ,
 PRIMARY KEY(realm,project_id)
);
CREATE INDEX IF NOT EXISTS governance_watch_due ON governance_project_watch(next_at) WHERE next_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS governance_project_inspections (
 realm TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id) ON DELETE CASCADE,
 fact JSONB NOT NULL, source JSONB NOT NULL, revisit_at TIMESTAMPTZ, PRIMARY KEY(realm,project_id,task_id),
 FOREIGN KEY(realm,project_id) REFERENCES governance_project_watch(realm,project_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS governance_inspection_timer ON governance_project_inspections(realm,project_id,revisit_at) WHERE revisit_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS governance_project_reports (
 realm TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('daily','weekly')),
 period DATE NOT NULL, generated_at TIMESTAMPTZ NOT NULL, facts JSONB NOT NULL,
 PRIMARY KEY(realm,project_id,kind,period),
 FOREIGN KEY(realm,project_id) REFERENCES governance_project_watch(realm,project_id) ON DELETE CASCADE
);
