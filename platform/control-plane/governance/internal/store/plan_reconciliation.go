package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Scheduler and governed execution share the cluster database. During startup
// the scheduler schema may not be installed yet. Absence is never failure
// evidence, and does not block outbox delivery.
func schedulerLedgerReady(ctx context.Context, tx pgx.Tx) (bool, error) {
	var ready bool
	err := tx.QueryRow(ctx, `SELECT to_regclass('scheduler_tasks') IS NOT NULL
	  AND to_regclass('scheduler_dead_letters') IS NOT NULL`).Scan(&ready)
	return ready, err
}

// ReconcilePlanRuns closes the gap after Scheduler accepts a pending run.
// Only a matching terminal decision AND its dead letter establish a lost run.
// A missing heartbeat, a failed RPC or a superseded placement cannot do so.
// The scheduler attempt belongs to this run ID, independently of r.attempt.
func (s *Store) ReconcilePlanRuns(ctx context.Context) (int64, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	if ready, err := schedulerLedgerReady(ctx, tx); err != nil || !ready {
		return 0, err
	}
	// Lock the exact batch across replicas. Only project the decision, never
	// manufacture a result, acceptance, stop attestation or a new attempt.
	var count int64
	err = tx.QueryRow(ctx, `WITH picked AS MATERIALIZED (
	  SELECT t.realm,t.id AS task_id,r.id AS run_id,r.attempt,s.attempt AS scheduler_attempt,s.node_id,
	         CASE WHEN s.state='PLACED' THEN 'ASSIGNED' ELSE 'FAILED' END AS state,
	         CASE WHEN s.state='FAILED' THEN
	            CASE split_part(d.reason,':',1) WHEN 'node_lost' THEN 'node_lost'
	                 WHEN 'max_stall' THEN 'orphaned' ELSE 'scheduler_failed' END END AS failure_kind
	  FROM governance_delegation_tasks t
	  JOIN governance_plan_bindings b ON b.task_id=t.id
	  JOIN governance_task_runs r ON r.realm=t.realm AND r.task_id=t.id AND r.id=t.scheduler_task_id
	  JOIN scheduler_tasks s ON s.task_id=r.id AND s.realm=r.realm AND s.project_id=t.project_id AND s.worker_id=r.worker_id
	  LEFT JOIN scheduler_dead_letters d ON d.realm=s.realm AND d.task_id=s.task_id AND d.attempt=s.attempt AND d.node_id=s.node_id
	  WHERE r.scheduler_task_id=r.id AND t.assignee_worker_id=r.worker_id AND r.state=t.state
	    AND t.business_state IN ('ASSIGNED','EXECUTING') AND s.attempt>0 AND s.node_id<>''
	    AND t.assigned_node_id IN ('',s.node_id) AND r.assigned_node_id IN ('',s.node_id)
	    AND ((s.state='PLACED' AND r.state='QUEUED')
	      OR (s.state='FAILED' AND d.task_id IS NOT NULL AND
	        (r.state IN ('QUEUED','ASSIGNED','RUNNING','CANCELLING') OR (r.state='FAILED' AND coalesce(r.failure_kind,'')=''))))
	    AND r.attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=t.realm AND task_id=t.id)
	    AND NOT EXISTS (SELECT FROM governance_task_results WHERE run_id=r.id)
	  ORDER BY t.updated_at,t.id LIMIT 32 FOR UPDATE OF t,r SKIP LOCKED FOR SHARE OF s SKIP LOCKED
	), runs AS (
	  UPDATE governance_task_runs r SET state=p.state,assigned_node_id=p.node_id,failure_kind=p.failure_kind,
	    ended_at=CASE WHEN p.state='FAILED' THEN coalesce(r.ended_at,now()) ELSE r.ended_at END
	  FROM picked p WHERE r.id=p.run_id
	), tasks AS (
	  UPDATE governance_delegation_tasks t SET state=p.state,assigned_node_id=p.node_id,updated_at=now()
	  FROM picked p WHERE t.id=p.task_id
	), ack AS (
	  UPDATE governance_task_scheduling q SET delivered_at=now(),last_error='',delivery_token=NULL,lease_until=NULL
	  FROM picked p WHERE q.realm=p.realm AND q.run_id=p.run_id AND q.delivered_at IS NULL
	), audit AS (
	  INSERT INTO governance_task_audit(id,realm,task_id,event,actor,detail)
	  SELECT gen_random_uuid()::text,realm,task_id,'scheduler_failed','scheduler',
	    jsonb_build_object('run_id',run_id,'attempt',attempt,'scheduler_attempt',scheduler_attempt,
	      'state',state,'failure_kind',failure_kind,'node_id',node_id)
	  FROM picked WHERE state='FAILED'
	) SELECT count(*) FROM picked`).Scan(&count)
	if err != nil {
		return 0, err
	}
	return count, tx.Commit(ctx)
}

// A delayed success can race the background projection. Serialize with the
// scheduler's terminal decision while the caller holds the task and run locks.
// A matching failure receipt can still provide authenticated stop evidence.
func checkSchedulerResult(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, run domain.TaskRun, result domain.TaskResult) error {
	if task.SchedulerTaskID != run.ID || run.SchedulerTaskID != run.ID {
		return nil
	}
	if ready, err := schedulerLedgerReady(ctx, tx); err != nil || !ready {
		return err
	}
	var state, node string
	err := tx.QueryRow(ctx, `SELECT state,coalesce(node_id,'') FROM scheduler_tasks
	  WHERE realm=$1 AND task_id=$2 FOR SHARE`, task.Realm, run.ID).Scan(&state, &node)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if node != result.NodeID || (state == "FAILED" && result.State != domain.DelegationFailed) ||
		(state == "ABORTED" && result.State != domain.DelegationCancelled) ||
		(state == "COMPLETED" && result.State != domain.DelegationCompleted) {
		return ErrConflict
	}
	return nil
}
