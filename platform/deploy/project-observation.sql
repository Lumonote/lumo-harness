-- psql parameters are data, never identifiers. No task text or credentials
-- leave the database. The handoff run ID is consumed in memory only.
\getenv realm LUMO_CHECK_REALM
\getenv project LUMO_CHECK_PROJECT_ID
\getenv focus LUMO_CHECK_TASK_ID
\getenv hours LUMO_CHECK_HOURS
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '8s';
WITH recent AS MATERIALIZED (
  SELECT r.realm,r.id,r.task_id,r.attempt,r.assigned_node_id AS node,r.worker_id,
         r.state,r.failure_kind,r.ended_at,r.started_at,r.created_at,
         r.id=t.scheduler_task_id AND r.id=r.scheduler_task_id AND r.state=t.state
           AND r.assigned_node_id=t.assigned_node_id AND r.worker_id=t.assignee_worker_id
           AND h.run_id=r.id AND h.attempt=r.attempt AS current_attempt
  FROM governance_delegation_tasks t
  JOIN governance_task_runs r ON r.realm=t.realm AND r.task_id=t.id
  LEFT JOIN governance_progress_heads h ON h.realm=t.realm AND h.task_id=t.id
  WHERE t.realm=:'realm' AND t.project_id=:'project'
    AND coalesce(r.ended_at,r.started_at,r.created_at)
      BETWEEN statement_timestamp()-make_interval(hours => :'hours'::int) AND statement_timestamp()
), receipts AS (
  SELECT r.*,coalesce(d.manifest_digest,m.digest) AS manifest,
         lower(trim(d.contract#>>'{execution_context,engine}')) AS engine,
         d.contract->>'kind'='device' AND EXISTS (
           SELECT FROM governance_device_commands c WHERE c.realm=r.realm AND c.node_id=r.node
             AND c.action='execute_task' AND c.run_id=r.id AND c.state='completed'
             AND c.connection_id<>'' AND c.session_ref=d.contract->>'session_ref') AS device
  FROM recent r
  JOIN governance_task_results e ON e.realm=r.realm AND e.run_id=r.id AND e.task_id=r.task_id
    AND e.payload->>'state'='COMPLETED' AND e.payload->>'run_id'=r.id AND e.payload->>'task_id'=r.task_id
    AND e.payload->>'node_id'=r.node
  JOIN scheduler_tasks s ON s.realm=r.realm AND s.task_id=r.id AND s.project_id=:'project'
    AND s.node_id=r.node AND s.worker_id=r.worker_id AND s.state='COMPLETED'
  LEFT JOIN governance_trusted_deliveries d ON d.realm=r.realm AND d.run_id=r.id AND d.task_id=r.task_id
    AND d.contract->>'node_id'=r.node AND d.contract->>'run_id'=r.id AND d.contract->>'task_id'=r.task_id
    AND d.contract->>'realm'=r.realm AND d.contract->>'worker_id'=r.worker_id
    AND d.contract->>'session_ref'=e.payload->>'session_ref' AND d.contract->>'attempt'=r.attempt::text
    AND d.contract->>'kind' IN ('device','agent') AND d.manifest->>'contract_digest'=d.contract_digest
    AND d.manifest_digest ~ '^[a-f0-9]{64}$'
  LEFT JOIN governance_run_output_manifests m ON m.realm=r.realm AND m.run_id=r.id AND m.task_id=r.task_id
    AND m.manifest->>'run_id'=r.id AND m.manifest->>'task_id'=r.task_id AND m.digest ~ '^[a-f0-9]{64}$'
  WHERE r.current_attempt AND r.state='COMPLETED' AND r.node<>'' AND r.started_at<=r.ended_at
    AND coalesce(d.manifest_digest,m.digest) IS NOT NULL
), recovered AS (
  SELECT n.task_id,n.id,n.attempt,n.manifest,
         ceil(extract(epoch FROM n.started_at-f.ended_at)*1000)::bigint AS resume_ms
  FROM recent f JOIN receipts n ON f.task_id=n.task_id AND f.attempt+1=n.attempt
  JOIN scheduler_tasks s ON s.realm=f.realm AND s.task_id=f.id AND s.project_id=:'project'
    AND s.node_id=f.node AND s.state='FAILED' AND s.worker_id=f.worker_id
  JOIN scheduler_dead_letters l ON l.realm=s.realm AND l.task_id=s.task_id AND l.attempt=s.attempt
    AND l.node_id=s.node_id AND split_part(l.reason,':',1)='node_lost'
  WHERE f.state='FAILED' AND f.failure_kind='node_lost' AND f.node<>'' AND f.node<>n.node
    AND f.ended_at<=n.created_at AND n.created_at<=n.started_at
    AND NOT EXISTS (SELECT FROM governance_task_results e WHERE e.realm=f.realm AND e.run_id=f.id
                      AND e.payload->>'state'='COMPLETED')
), anomalies AS (
  SELECT left(encode(sha256(convert_to(r.task_id,'UTF8')),'hex'),24) AS task_ref,
         left(encode(sha256(convert_to(r.id,'UTF8')),'hex'),24) AS run_ref,
         r.attempt, coalesce(q.delivery_attempts,0) AS deliveries,
         CASE WHEN q.delivered_at IS NULL AND q.lease_until<=statement_timestamp() THEN 'expired'
              WHEN q.delivered_at IS NULL AND q.last_error<>'' THEN 'deferred'
              WHEN r.failure_kind='node_lost' THEN 'node_lost'
              ELSE 'failed' END AS reason,
         x.attempt AS resumed_attempt,x.resume_ms
  FROM recent r
  LEFT JOIN governance_task_scheduling q ON q.realm=r.realm AND q.run_id=r.id
  LEFT JOIN recovered x ON x.task_id=r.task_id AND x.attempt=r.attempt+1
  WHERE r.state='FAILED' OR (q.delivered_at IS NULL AND (q.last_error<>'' OR q.lease_until<=statement_timestamp()))
  ORDER BY coalesce(r.ended_at,r.started_at,r.created_at) DESC,r.id LIMIT 20
)
SELECT json_build_object(
  'read_only',current_setting('transaction_read_only')='on',
  'active',EXISTS(SELECT FROM projects WHERE realm=:'realm' AND id=:'project' AND status='active'),
  'devices',(SELECT count(DISTINCT node) FROM receipts WHERE device),
  'engines',(SELECT count(DISTINCT engine) FROM receipts WHERE engine<>''),
  'recoveries',count(*),
  'resume_p95_ms',percentile_disc(0.95) WITHIN GROUP (ORDER BY resume_ms),
  'focus_run',(SELECT id FROM recovered WHERE task_id=:'focus'),
  'focus_attempt',(SELECT attempt FROM recovered WHERE task_id=:'focus'),
  'focus_manifest',(SELECT manifest FROM recovered WHERE task_id=:'focus'),
  'focus_ms',(SELECT resume_ms FROM recovered WHERE task_id=:'focus'),
  'anomalies',(SELECT coalesce(json_agg(a),'[]'::json) FROM anomalies a)
) FROM recovered;
ROLLBACK;
