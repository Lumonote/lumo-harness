CREATE TABLE IF NOT EXISTS governance_task_scheduling (
  run_id TEXT PRIMARY KEY REFERENCES governance_task_runs(id),
  realm TEXT NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  last_error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS governance_task_scheduling_pending_idx
  ON governance_task_scheduling(next_attempt_at) WHERE delivered_at IS NULL;
ALTER TABLE governance_task_scheduling ADD COLUMN IF NOT EXISTS avoid_node_id TEXT NOT NULL DEFAULT '';
