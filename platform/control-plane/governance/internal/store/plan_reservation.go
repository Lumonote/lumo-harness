package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Keep the planner's eligibility and match score. Equal-score candidates
// compete on live load, not the scanner's potentially stale local copy.
func chooseWorker(candidates []domain.DelegationCandidate, loads, limits map[string]int) int {
	best := -1
	for i, c := range candidates {
		if !c.Eligible {
			continue
		}
		active, limit := loads[c.WorkerID], limits[c.WorkerID]
		if limit > 0 && (active >= limit || c.WorkerKind == domain.WorkerAgent && active*5 > limit*4) {
			continue
		}
		if best < 0 || c.Score > candidates[best].Score || c.Score == candidates[best].Score && active < loads[candidates[best].WorkerID] {
			best = i
		}
	}
	return best
}

const leasedWorkerLoad = `SELECT worker_id,count(*) FROM (
 SELECT coalesce(nullif(assignee_worker_id,''),'user:'||assignee_user_id) AS worker_id
 FROM governance_delegation_tasks WHERE realm=$1 AND state IN ('ASSIGNED','QUEUED','RUNNING','CANCELLING')
 UNION ALL SELECT worker_id FROM governance_plan_reservations WHERE realm=$1 AND expires_at>statement_timestamp()
) AS load WHERE worker_id=ANY($2) GROUP BY worker_id`

// This short allocation transaction ends before creating a task, checking
// evidence or contacting the scheduler. Only one allocator per realm ranks
// the shared load at a time. A reservation is never permission to execute.
func (s *Store) ReservePlanWorker(ctx context.Context, p *domain.ProjectPlan, key, token string, candidates []domain.DelegationCandidate, limits map[string]int) (int, error) {
	if len(candidates) == 0 || token == "" {
		return -1, ErrBadRequest
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return -1, err
	}
	defer tx.Rollback(ctx)
	var personLimit, parallel int
	err = tx.QueryRow(ctx, `SELECT coalesce((spec->>'person_limit')::int,0),(spec->>'parallel')::int
	  FROM governance_project_plans WHERE id=$1 AND realm=$2 AND project_id=$3 AND rev=$4 AND active AND pending IS NULL FOR UPDATE`,
		p.ID, p.Realm, p.Project, p.Revision).Scan(&personLimit, &parallel)
	if errors.Is(err, pgx.ErrNoRows) {
		return -1, ErrConflict
	}
	if err != nil {
		return -1, err
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1),hashtext('plan-allocator'))`, p.Realm); err != nil {
		return -1, err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM governance_plan_reservations WHERE realm=$1 AND expires_at<=statement_timestamp()`, p.Realm); err != nil {
		return -1, err
	}
	var free bool
	err = tx.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM governance_plan_bindings WHERE plan_id=$1 AND node_id=$2)
 AND NOT EXISTS(SELECT FROM governance_plan_reservations WHERE plan_id=$1 AND node_id=$2)
 AND (SELECT count(*) FROM governance_plan_bindings b JOIN governance_delegation_tasks t ON t.id=b.task_id WHERE b.plan_id=$1 AND t.state IN ('ASSIGNED','QUEUED','RUNNING','CANCELLING'))
 + (SELECT count(*) FROM governance_plan_reservations WHERE plan_id=$1)<$3`, p.ID, key, parallel).Scan(&free)
	if err != nil {
		return -1, err
	}
	if !free {
		return -1, ErrConflict
	}
	// Never widen a persisted cap based on a stale caller snapshot. Zero
	// continues to mean no human limit, independent of the agent policy.
	effective := make(map[string]int, len(candidates))
	ids := make([]string, len(candidates))
	for i, c := range candidates {
		ids[i] = c.WorkerID
		limit := limits[c.WorkerID]
		if c.WorkerKind == domain.WorkerHuman && personLimit > 0 && (limit == 0 || personLimit < limit) {
			limit = personLimit
		}
		effective[c.WorkerID] = limit
	}
	rows, err := tx.Query(ctx, leasedWorkerLoad, p.Realm, ids)
	if err != nil {
		return -1, err
	}
	loads := map[string]int{}
	for rows.Next() {
		var id string
		var active int
		if err = rows.Scan(&id, &active); err != nil {
			rows.Close()
			return -1, err
		}
		loads[id] = active
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return -1, err
	}
	best := chooseWorker(candidates, loads, effective)
	if best < 0 {
		return -1, ErrPlanCapacity
	}
	worker := candidates[best].WorkerID
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))`, p.Realm, worker); err != nil {
		return -1, err
	}
	// A retry may have committed while the allocator waited on the worker.
	if limit := effective[worker]; limit > 0 {
		var active int
		if err = tx.QueryRow(ctx, `SELECT coalesce(sum(l.n),0)::int FROM (`+leasedWorkerLoad+`) l(id,n)`, p.Realm, []string{worker}).Scan(&active); err != nil {
			return -1, err
		}
		loads[worker] = active
		if chooseWorker(candidates[best:best+1], loads, effective) < 0 {
			return -1, ErrPlanCapacity
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO governance_plan_reservations(realm,worker_id,plan_id,node_id,rev,token,expires_at)
 VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '30 seconds')`, p.Realm, worker, p.ID, key, p.Revision, token)
	if err != nil {
		return -1, err
	}
	return best, tx.Commit(ctx)
}

func (s *Store) ReleasePlanWorker(ctx context.Context, realm, token string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM governance_plan_reservations WHERE realm=$1 AND token=$2`, realm, token)
	return err
}

func consumePlanWorker(ctx context.Context, tx pgx.Tx, p domain.ProjectPlan, key, worker, token string) error {
	tag, err := tx.Exec(ctx, `DELETE FROM governance_plan_reservations WHERE realm=$1 AND plan_id=$2 AND node_id=$3 AND rev=$4 AND worker_id=$5 AND token=$6 AND expires_at>clock_timestamp()`, p.Realm, p.ID, key, p.Revision, worker, token)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}
