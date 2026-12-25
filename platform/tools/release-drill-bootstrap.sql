-- Disposable exercise only. Services own these relations outside migrate.sh.
-- Define only their migration dependencies. Never apply this to a deployment.
CREATE TABLE scheduler_tasks (realm text, node_id text, cluster_id text, priority int, created_at bigint, state text);
CREATE TABLE scheduler_nodes (realm text, node_id text, cluster_id text);
CREATE TABLE scheduler_task_attempts (realm text, node_id text);
CREATE TABLE scheduler_leader_lease (realm text);
CREATE TABLE scheduler_dispatch_outbox (task_id text, attempt int);
CREATE TABLE scheduler_control_commands (task_id text);
CREATE TABLE project_spaces (realm text, space_id text, project_id text, name text);
CREATE TABLE project_automations (id text);
CREATE TABLE collab_documents (doc_id text PRIMARY KEY);
CREATE TABLE threads (id text PRIMARY KEY, realm text, task_id text);
CREATE TABLE flow_trigger_outbox (id bigint PRIMARY KEY, replay_of_run_id text);
CREATE TABLE flow_runs (id text PRIMARY KEY, trigger_id bigint);
CREATE TABLE governance_delegation_tasks (id text PRIMARY KEY, realm text, project_id text,
  created_at timestamptz, state text, assignee_worker_id text, assignee_user_id text);
CREATE TABLE governance_task_runs (id text PRIMARY KEY, realm text, task_id text, attempt int,
  session_ref text, created_at timestamptz);
CREATE TABLE governance_roles (realm text, id text, PRIMARY KEY (realm,id));
CREATE TABLE governance_users (realm text, id text, PRIMARY KEY (realm,id));
CREATE TABLE governance_auth_security_events (event text);
CREATE TABLE governance_agent_presets (id text);
CREATE TABLE governance_auth_sessions (realm text, user_id text, last_seen_at timestamptz, created_at timestamptz, session_id text);
CREATE TABLE governance_task_artifacts (id text);
CREATE TABLE governance_desktop_nodes (realm text, id text, PRIMARY KEY (realm,id));
CREATE TABLE governance_device_connections (id text);
CREATE TABLE knowledge_library_files (doc_id text PRIMARY KEY);
CREATE TABLE usage_ledger (ts timestamptz, cost_type text);
CREATE TABLE connector_approvals (status text);
