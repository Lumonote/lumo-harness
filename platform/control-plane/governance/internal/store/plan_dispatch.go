package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

var ErrPlanBudget = errors.New("项目已达到预算硬上限")
var ErrPlanCapacity = errors.New("执行者在办任务已达上限")
var ErrPlanParallel = errors.New("超过计划并发上限")
var ErrPlanMember = errors.New("执行者不在当前可用项目成员中")

// Select active members before building profiles. ListUsers is a directory
// preview capped at 200 realm users, not a complete project candidate set.
func (s *Store) PlanWorkerProfiles(ctx context.Context, realm, project string) ([]domain.UserProfile, error) {
	rows, err := s.pool.Query(ctx, `SELECT u.id,u.realm,u.display_name,u.primary_dept_id,u.status,u.source,u.created_at,u.updated_at
 FROM project_members m JOIN projects p ON p.id=m.project_id
 JOIN governance_users u ON u.realm=p.realm AND u.id=m.user_id
 WHERE p.realm=$1 AND p.id=$2 AND p.status='active' AND u.status='active'
 ORDER BY u.display_name,u.id`, realm, project)
	if err != nil {
		return nil, err
	}
	users, err := pgx.CollectRows(rows, pgx.RowToStructByPos[domain.User])
	if err != nil {
		return nil, err
	}
	humans, err := s.userProfiles(ctx, realm, project, users)
	if err != nil {
		return nil, err
	}
	return s.workerProfiles(ctx, realm, project, "", humans, true)
}

func checkPlanResource(ctx context.Context, tx pgx.Tx, p domain.ProjectPlan, t domain.DelegatedTask) error {
	var configured bool
	if err := tx.QueryRow(ctx, `SELECT to_regclass('budget_trees') IS NOT NULL`).Scan(&configured); err != nil {
		return err
	}
	if configured {
		var hard bool
		err := tx.QueryRow(ctx, `SELECT coalesce(budget,0) < -coalesce(overdraft,0) FROM budget_trees WHERE kind='project' AND id=$1 FOR SHARE`, p.Project).Scan(&hard)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if hard {
			return ErrPlanBudget
		}
	}
	// Serialize capacity checks across plan scanners, including other projects.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))`, p.Realm, t.AssigneeWorkerID); err != nil {
		return err
	}
	limit := p.Spec.PersonLimit
	if strings.HasPrefix(t.AssigneeWorkerID, "user:") {
		var member string
		err := tx.QueryRow(ctx, `SELECT u.id FROM governance_users u JOIN project_members m ON m.user_id=u.id WHERE u.realm=$1 AND m.project_id=$2 AND u.id=$3 AND u.status='active' FOR SHARE OF m,u`, p.Realm, p.Project, t.AssigneeUserID).Scan(&member)
		if errors.Is(err, pgx.ErrNoRows) || t.AssigneeWorkerID != "user:"+t.AssigneeUserID {
			return ErrPlanMember
		}
		if err != nil {
			return err
		}
	} else {
		err := tx.QueryRow(ctx, `SELECT max_concurrency FROM governance_agent_presets WHERE realm=$1 AND 'agent:'||id=$2 AND status='active' AND (project_id='' OR project_id=$3) FOR SHARE`, p.Realm, t.AssigneeWorkerID, p.Project).Scan(&limit)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrPlanMember
		}
		if err != nil {
			return err
		}
	}
	if limit > 0 {
		var active int
		// The current task has already been inserted in this transaction.
		if err := tx.QueryRow(ctx, `SELECT coalesce(sum(l.n),0)::int FROM (`+leasedWorkerLoad+`) l(id,n)`, p.Realm, []string{t.AssigneeWorkerID}).Scan(&active); err != nil {
			return err
		}
		if active > limit {
			return ErrPlanCapacity
		}
	}
	return nil
}

// Recovery creates a new attempt, never a new plan binding. Check the updated
// worker and the plan-wide limit before committing the new scheduling record.
func checkPlanRecovery(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, run domain.TaskRun, assignment *TaskRunAssignment, recovery *RecoveryDecision) error {
	if task.ProjectID == "" {
		return nil
	}
	p, err := readPlan(tx.QueryRow(ctx, `SELECT `+planColumns+` FROM governance_plan_bindings b
 JOIN governance_project_plans p ON p.id=b.plan_id WHERE b.task_id=$1 AND p.project_id=$2 AND p.realm=$3 FOR UPDATE OF p`, task.ID, task.ProjectID, task.Realm))
	if errors.Is(err, ErrNotFound) {
		if recovery != nil && recovery.Expected != nil {
			return ErrConflict
		}
		return nil
	}
	if err != nil {
		return err
	}
	if _, err = planRole(ctx, tx, p.Realm, p.Project, p.Owner, true); err != nil {
		return err
	}
	if recovery != nil {
		if expected := recovery.Expected; expected != nil {
			if p.ID != expected.Plan || p.Revision != expected.Revision {
				return ErrConflict
			}
		} else if recovery.SchedulerID == nil || *recovery.SchedulerID == "" {
			// The operations console has a scheduler projection but no plan snapshot.
			return ErrConflict
		}
		if recovery.Actor != p.Owner {
			if _, err = planRole(ctx, tx, p.Realm, p.Project, recovery.Actor, true); err != nil {
				return err
			}
		}
	}
	if assignment != nil {
		task.AssigneeUserID, task.AssigneeWorkerID = assignment.UserID, assignment.WorkerID
	}
	if task.AssigneeWorkerID != run.WorkerID {
		return ErrConflict
	}
	if err = checkPlanResource(ctx, tx, p, task); err != nil {
		if errors.Is(err, ErrPlanCapacity) || errors.Is(err, ErrPlanMember) || errors.Is(err, ErrPlanBudget) {
			return fmt.Errorf("%w: %w", ErrConflict, err)
		}
		return err
	}
	var active int
	err = tx.QueryRow(ctx, `SELECT count(*)+(SELECT count(*) FROM governance_plan_reservations WHERE plan_id=$1 AND expires_at>statement_timestamp()) FROM governance_plan_bindings b JOIN governance_delegation_tasks t ON t.id=b.task_id WHERE b.plan_id=$1 AND t.state IN ('ASSIGNED','QUEUED','RUNNING','CANCELLING')`, p.ID).Scan(&active)
	if err != nil {
		return err
	}
	if active > p.Spec.Parallel {
		return fmt.Errorf("%w: %w", ErrConflict, ErrPlanParallel)
	}
	return nil
}

func (s *Store) PlanReassignmentLimit(ctx context.Context, task domain.DelegatedTask, preview *domain.PlanChange) (int, bool, error) {
	if task.ProjectID == "" {
		return 0, false, nil
	}
	var limit int
	var plan, run string
	var revision int
	err := s.pool.QueryRow(ctx, `SELECT coalesce((p.spec->>'person_limit')::int,0),p.id,p.rev,coalesce(h.run_id,'')
 FROM governance_plan_bindings b JOIN governance_project_plans p ON p.id=b.plan_id
 LEFT JOIN governance_progress_heads h ON h.task_id=b.task_id AND h.realm=p.realm
 WHERE b.task_id=$1 AND p.project_id=$2 AND p.realm=$3`, task.ID, task.ProjectID, task.Realm).Scan(&limit, &plan, &revision, &run)
	if preview != nil && (errors.Is(err, pgx.ErrNoRows) || err == nil && (plan != preview.ID || revision != preview.Expected || run != preview.RunID)) {
		return 0, false, ErrConflict
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	return limit, err == nil, err
}

// Plans arrive in check_at order. Preserve two oldest scan slots, then fill
// from the ranked ready frontier. Rotate blocked plans through unused slots.
func scanBatch(plans []*domain.ProjectPlan) []*domain.ProjectPlan {
	const limit = 8
	if len(plans) <= limit {
		return plans
	}
	selected := make([]*domain.ProjectPlan, 0, limit)
	seen := map[string]bool{}
	add := func(p *domain.ProjectPlan) {
		if !seen[p.ID] && len(selected) < limit {
			selected = append(selected, p)
			seen[p.ID] = true
		}
	}
	add(plans[0])
	add(plans[1])
	for _, item := range domain.ReadyPlanQueue(plans) {
		add(item.Plan)
		if len(selected) == limit {
			return selected
		}
	}
	for _, p := range plans {
		add(p)
	}
	return selected
}

// check_at is a short, reclaimable scan lease, not an execution lease. The plan
// row lock and unique node binding are the definitive dispatch fence.
func (s *Store) PendingPlans(ctx context.Context) ([]*domain.ProjectPlan, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `SELECT `+planColumns+` FROM governance_project_plans p WHERE active AND pending IS NULL AND check_at<=now()
 AND (SELECT count(*) FROM governance_plan_bindings b WHERE b.plan_id=p.id)<jsonb_array_length(spec->'nodes')
 ORDER BY check_at,id LIMIT 32 FOR UPDATE SKIP LOCKED`)
	if err != nil {
		return nil, err
	}
	plans, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*domain.ProjectPlan, error) { p, e := readPlan(row); return &p, e })
	if err != nil {
		return nil, err
	}
	if err = planBindings(ctx, tx, plans, false); err != nil {
		return nil, err
	}
	plans = scanBatch(plans)
	if len(plans) > 0 {
		ids := make([]string, len(plans))
		for i, p := range plans {
			ids[i] = p.ID
		}
		if _, err = tx.Exec(ctx, `UPDATE governance_project_plans SET check_at=now()+interval '12 seconds' WHERE id=ANY($1)`, ids); err != nil {
			return nil, err
		}
	}
	return plans, tx.Commit(ctx)
}

func (s *Store) PlanIssue(ctx context.Context, p *domain.ProjectPlan, key, reason string) error {
	_, err := s.pool.Exec(ctx, `UPDATE governance_project_plans SET issues=issues||jsonb_build_object($3::text,$4::text) WHERE id=$1 AND rev=$2 AND active AND NOT EXISTS(SELECT FROM governance_plan_bindings WHERE plan_id=$1 AND node_id=$3)`, p.ID, p.Revision, key, reason)
	return err
}

func (s *Store) BindPlanTask(ctx context.Context, expected *domain.ProjectPlan, key, token string, task domain.DelegatedTask, run domain.TaskRun) error {
	_, err := s.createDelegatedTaskWithHook(ctx, task, &run, func(ctx context.Context, tx pgx.Tx, t domain.DelegatedTask, r domain.TaskRun) error {
		p, err := readPlan(tx.QueryRow(ctx, `SELECT `+planColumns+` FROM governance_project_plans p WHERE id=$1 AND realm=$2 AND project_id=$3 AND owner_id=$4 AND rev=$5 AND active FOR UPDATE`, expected.ID, t.Realm, t.ProjectID, t.RequesterUserID, expected.Revision))
		if err != nil {
			return err
		}
		if _, err = planRole(ctx, tx, p.Realm, p.Project, p.Owner, true); err != nil {
			return err
		}
		if err = planBindings(ctx, tx, []*domain.ProjectPlan{&p}, false); err != nil {
			return err
		}
		var n domain.PlanNode
		for _, node := range p.Spec.Nodes {
			if node.ID == key {
				n = node
				break
			}
		}
		if n.ID == "" || !p.Ready(n) || n.Worker != "" && n.Worker != t.AssigneeWorkerID || r.WorkerID != t.AssigneeWorkerID {
			return ErrConflict
		}
		if err = consumePlanWorker(ctx, tx, p, key, t.AssigneeWorkerID, token); err != nil {
			return err
		}
		if err = checkPlanResource(ctx, tx, p, t); err != nil {
			return err
		}
		inputs := make([]domain.PlanInput, 0, len(n.Depends))
		for _, dep := range n.Depends {
			id := p.Bindings[dep].Task
			var accepted bool
			var runID string
			var receipt []byte
			err = tx.QueryRow(ctx, `SELECT t.business_state='DONE',r.id,e.payload FROM governance_delegation_tasks t JOIN governance_task_runs r ON r.realm=t.realm AND r.task_id=t.id
    JOIN governance_task_results e ON e.realm=r.realm AND e.run_id=r.id AND e.task_id=t.id
    WHERE t.realm=$1 AND t.id=$2 AND t.project_id=$3 AND t.state='COMPLETED' AND t.business_state NOT IN ('REJECTED','ARCHIVED')
    AND r.attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=t.realm AND task_id=t.id)
    AND r.state='COMPLETED' AND e.payload->>'state'='COMPLETED' FOR SHARE OF t,r,e`, p.Realm, id, p.Project).Scan(&accepted, &runID, &receipt)
			if err != nil {
				return fmt.Errorf("%w: 依赖结果未就绪: %v", ErrConflict, err)
			}
			if n.Policy != "completed" {
				if !accepted {
					return ErrConflict
				}
				if _, err = requireRunReviewTx(ctx, tx, p.Realm, id); err != nil {
					return err
				}
				if err = requireCurrentChildDeliveriesTx(ctx, tx, p.Realm, id); err != nil {
					return err
				}
			}
			inputs = append(inputs, domain.PlanInput{Node: dep, Run: runID, Digest: fmt.Sprintf("%x", sha256.Sum256(receipt))})
		}
		if _, err = tx.Exec(ctx, `INSERT INTO governance_plan_bindings(plan_id,node_id,rev,task_id,inputs) VALUES($1,$2,$3,$4,$5)`, p.ID, key, p.Revision, t.ID, inputs); err != nil {
			return err
		}
		if p.Room != "" {
			_, err = tx.Exec(ctx, `INSERT INTO governance_conversation_task_links(id,realm,created_by,conversation_kind,conversation_id,task_id,project_id,visibility) VALUES($1,$2,$3,'room',$4,$5,$6,'project')`, "plan_"+t.ID, p.Realm, p.Owner, p.Room, t.ID, p.Project)
			if err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE governance_project_plans SET issues=issues-$2::text,updated_at=now() WHERE id=$1`, p.ID, key)
		return err
	})
	return err
}
