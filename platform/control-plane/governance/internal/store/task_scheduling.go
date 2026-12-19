package store

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

const taskSchedulingDDL = `CREATE TABLE IF NOT EXISTS governance_task_scheduling (
  run_id TEXT PRIMARY KEY REFERENCES governance_task_runs(id),
  realm TEXT NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  last_error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS governance_task_scheduling_pending_idx
  ON governance_task_scheduling(next_attempt_at) WHERE delivered_at IS NULL;
ALTER TABLE governance_task_scheduling ADD COLUMN IF NOT EXISTS avoid_node_id TEXT NOT NULL DEFAULT '';
`

const runDeliveryDDL = `ALTER TABLE governance_task_scheduling
  ADD COLUMN IF NOT EXISTS delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
  ADD COLUMN IF NOT EXISTS delivery_token UUID,
  ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
`

const deliveryTurnsDDL = `CREATE TABLE IF NOT EXISTS governance_delivery_turns (
 realm TEXT PRIMARY KEY, last_served TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);
CREATE INDEX IF NOT EXISTS governance_delivery_ready_by_realm
 ON governance_task_scheduling(realm,next_attempt_at,run_id) WHERE delivered_at IS NULL;
INSERT INTO governance_delivery_turns(realm)
 SELECT DISTINCT realm FROM governance_task_scheduling WHERE delivered_at IS NULL
 ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION governance_enqueue_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO governance_delivery_turns(realm) VALUES(NEW.realm) ON CONFLICT DO NOTHING;
 PERFORM pg_notify('lumo_governance_run_ready','');
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER governance_wake_delivery AFTER INSERT ON governance_task_scheduling
 FOR EACH ROW WHEN (NEW.delivered_at IS NULL) EXECUTE FUNCTION governance_enqueue_delivery();
`

type PendingRun struct {
	Realm, RunID, AvoidNodeID string
	Attempts                  int
	token                     string
}

// ClaimRunSchedules rotates ready realms before reading project candidates.
// A realm with an arbitrarily deep backlog cannot hide another realm. Lock
// its turn only for the claim statement. Concurrent replicas skip it and the
// delivery rows, and a lost lease never rolls back another replica's turn.
func (s *Store) ClaimRunSchedules(ctx context.Context, limit int) ([]PendingRun, error) {
	if limit < 1 || limit > 32 {
		return nil, ErrBadRequest
	}
	rows, err := s.pool.Query(ctx, `WITH tenants AS MATERIALIZED (
    SELECT realm,last_served FROM governance_delivery_turns t
    WHERE EXISTS (SELECT FROM governance_task_scheduling q
      WHERE q.realm=t.realm AND q.delivered_at IS NULL AND q.next_attempt_at<=statement_timestamp()
        AND (q.lease_until IS NULL OR q.lease_until<=statement_timestamp()))
    ORDER BY last_served,realm LIMIT $1 FOR UPDATE SKIP LOCKED
 ), due AS MATERIALIZED (
    SELECT t.realm,t.last_served,q.run_id,q.next_attempt_at
    FROM tenants t CROSS JOIN LATERAL (
      SELECT run_id,next_attempt_at FROM governance_task_scheduling q WHERE q.realm=t.realm
        AND q.delivered_at IS NULL AND q.next_attempt_at<=statement_timestamp()
        AND (q.lease_until IS NULL OR q.lease_until<=statement_timestamp())
      ORDER BY next_attempt_at,run_id LIMIT 128
    ) q
 ), projects AS (
    SELECT d.*,row_number() OVER (PARTITION BY d.realm,t.project_id ORDER BY d.next_attempt_at,d.run_id) AS project_turn
    FROM due d JOIN governance_task_runs r ON r.realm=d.realm AND r.id=d.run_id
    JOIN governance_delegation_tasks t ON t.realm=d.realm AND t.id=r.task_id
 ), ranked AS (
    SELECT p.*,row_number() OVER (PARTITION BY realm ORDER BY project_turn,next_attempt_at,run_id) AS round
    FROM projects p
 ), picked AS MATERIALIZED (
    SELECT q.realm,q.run_id FROM governance_task_scheduling q JOIN ranked c ON c.run_id=q.run_id AND c.realm=q.realm
    WHERE q.delivered_at IS NULL AND q.next_attempt_at <= statement_timestamp()
      AND (q.lease_until IS NULL OR q.lease_until <= statement_timestamp())
    ORDER BY c.round,c.last_served,c.next_attempt_at,q.run_id LIMIT $1 FOR UPDATE OF q SKIP LOCKED
 ), served AS (
    UPDATE governance_delivery_turns SET last_served=clock_timestamp() WHERE realm IN (SELECT realm FROM picked)
 )
 UPDATE governance_task_scheduling q
	SET delivery_token=gen_random_uuid(),lease_until=clock_timestamp()+interval '60 seconds',
	    delivery_attempts=q.delivery_attempts+1
	FROM picked p WHERE p.run_id=q.run_id
	RETURNING q.realm,q.run_id,q.avoid_node_id,q.delivery_attempts,q.delivery_token::text`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (PendingRun, error) {
		var item PendingRun
		err := row.Scan(&item.Realm, &item.RunID, &item.AvoidNodeID, &item.Attempts, &item.token)
		return item, err
	})
}

// Equal jitter keeps a minimum cooldown even when a whole cluster retries.
// The first delay is 2.5–5s and the window stops growing at five minutes.
func deliveryBackoff(attempt int) time.Duration {
	ceiling := min(5*time.Second<<(min(max(attempt, 1), 7)-1), 5*time.Minute)
	return ceiling/2 + rand.N(ceiling/2)
}

var ErrDeliveryLeaseLost = errors.New("run delivery lease lost")

func (s *Store) DeferRunSchedule(ctx context.Context, item PendingRun, detail string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE governance_task_scheduling
	  SET last_error=left($4,1024),next_attempt_at=clock_timestamp()+$5::bigint*interval '1 millisecond',
	      delivery_token=NULL,lease_until=NULL
	  WHERE realm=$1 AND run_id=$2 AND delivery_token=$3::uuid AND delivered_at IS NULL
	    AND lease_until>clock_timestamp()`, item.Realm, item.RunID, item.token, detail, deliveryBackoff(item.Attempts).Milliseconds())
	if err == nil && tag.RowsAffected() == 0 {
		return ErrDeliveryLeaseLost
	}
	return err
}

type RunDeliveryBacklog struct {
	Pending, Deferred, Expired int64
	OldestSeconds              float64
}

func (s *Store) RunDeliveryBacklog(ctx context.Context) (RunDeliveryBacklog, error) {
	var stats RunDeliveryBacklog
	err := s.pool.QueryRow(ctx, `SELECT count(*),
	  count(*) FILTER (WHERE q.last_error<>''),
	  count(*) FILTER (WHERE q.lease_until<=statement_timestamp()),
	  greatest(0,extract(epoch FROM statement_timestamp()-min(r.created_at)))::float8
	  FROM governance_task_scheduling q JOIN governance_task_runs r ON r.id=q.run_id AND r.realm=q.realm
	  WHERE q.delivered_at IS NULL`).Scan(&stats.Pending, &stats.Deferred, &stats.Expired, &stats.OldestSeconds)
	return stats, err
}

// Check ownership as the final write so a stale response rolls back *both*
// projections, including after a lock wait. Keep task/run/outbox lock order
// consistent with reconciliation.
func (s *Store) RecordRunPlacement(ctx context.Context, item PendingRun, state, nodeID string) error {
	realm, runID := item.Realm, item.RunID
	if !domain.ValidDelegationState(state) {
		return fmt.Errorf("%w: invalid placement state", ErrBadRequest)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var taskID, currentState string
	err = tx.QueryRow(ctx, `SELECT t.id,t.state FROM governance_delegation_tasks t
	  JOIN governance_task_runs r ON r.task_id=t.id AND r.realm=t.realm
	  WHERE t.realm=$1 AND r.id=$2 AND r.scheduler_task_id=r.id AND t.scheduler_task_id=r.id
	    AND r.attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=$1 AND task_id=t.id)
	  FOR UPDATE OF t`, realm, runID).Scan(&taskID, &currentState)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if err == nil && (currentState == domain.DelegationQueued || currentState == domain.DelegationAssigned) &&
		!(currentState == domain.DelegationAssigned && state == domain.DelegationQueued) {
		tag, err := tx.Exec(ctx, `UPDATE governance_task_runs SET state=$3,
		  assigned_node_id=CASE WHEN $4='' THEN assigned_node_id ELSE $4 END,last_error='',
		  ended_at=CASE WHEN $3 IN ('COMPLETED','FAILED','CANCELLED') THEN COALESCE(ended_at,now()) ELSE ended_at END
		  WHERE realm=$1 AND id=$2 AND state IN ('QUEUED','ASSIGNED')
		    AND NOT (state='ASSIGNED' AND $3='QUEUED')`, realm, runID, state, nodeID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 1 {
			if _, err := tx.Exec(ctx, `UPDATE governance_delegation_tasks SET state=$3,
		  assigned_node_id=CASE WHEN $4='' THEN assigned_node_id ELSE $4 END,
		  last_error='',updated_at=now() WHERE realm=$1 AND id=$2`, realm, taskID, state, nodeID); err != nil {
				return err
			}
		}
	}
	tag, err := tx.Exec(ctx, `UPDATE governance_task_scheduling
	  SET delivered_at=clock_timestamp(),last_error='',delivery_token=NULL,lease_until=NULL
	  WHERE realm=$1 AND run_id=$2 AND delivery_token=$3::uuid AND delivered_at IS NULL
	  AND lease_until>clock_timestamp()`, realm, runID, item.token)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrDeliveryLeaseLost
	}
	return tx.Commit(ctx)
}
