-- Report pointers contain no task text. Recipient membership and task
-- permissions are re-evaluated when listing and opening the report.
CREATE TABLE IF NOT EXISTS governance_report_inbox (
 realm TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, period DATE NOT NULL,
 user_id TEXT NOT NULL, owners_only BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(realm,project_id,kind,period,user_id),
 FOREIGN KEY(realm,project_id,kind,period) REFERENCES governance_project_reports(realm,project_id,kind,period) ON DELETE CASCADE,
 FOREIGN KEY(realm,user_id) REFERENCES governance_users(realm,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS governance_report_user_feed ON governance_report_inbox(realm,user_id,created_at DESC);
CREATE TABLE IF NOT EXISTS governance_recovery_approvals (
 realm TEXT NOT NULL, project_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES governance_task_runs(id) ON DELETE CASCADE,
 settings_rev BIGINT NOT NULL, owner_id TEXT NOT NULL, approved_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(realm,project_id,run_id),
 FOREIGN KEY(realm,project_id) REFERENCES governance_project_watch(realm,project_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS governance_inbox_reminders (
 realm TEXT NOT NULL, user_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id) ON DELETE CASCADE,
 revision TEXT NOT NULL, wake_at TIMESTAMPTZ NOT NULL, PRIMARY KEY(realm,user_id,task_id),
 FOREIGN KEY(realm,user_id) REFERENCES governance_users(realm,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS governance_reminder_expiry ON governance_inbox_reminders(wake_at);
CREATE INDEX IF NOT EXISTS governance_plan_snapshot_page ON governance_project_plans(realm,project_id,id);
CREATE INDEX IF NOT EXISTS governance_task_cost_source ON governance_task_runs(realm,session_ref,task_id) WHERE session_ref<>'';
