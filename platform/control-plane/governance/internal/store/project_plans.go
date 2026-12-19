package store

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"reflect"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

//go:embed project_plans.sql
var projectPlanDDL string

const planColumns = `p.id,p.realm,p.project_id,p.owner_id,p.room_id,p.source_id,p.rev,p.active,p.spec,p.updated_at,p.issues,p.pending`

func readPlan(row rowScanner) (domain.ProjectPlan, error) {
	var p domain.ProjectPlan
	var issues map[string]string
	err := row.Scan(&p.ID, &p.Realm, &p.Project, &p.Owner, &p.Room, &p.Source, &p.Revision, &p.Active, &p.Spec, &p.Updated, &issues, &p.Pending)
	p.Bindings = map[string]domain.PlanBinding{}
	for k, v := range issues {
		p.Bindings[k] = domain.PlanBinding{Issue: v}
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return p, ErrNotFound
	}
	return p, err
}

func planRole(ctx context.Context, tx pgx.Tx, realm, project, user string, write bool) (string, error) {
	var role string
	err := tx.QueryRow(ctx, `SELECT m.role FROM projects p JOIN project_members m ON m.project_id=p.id JOIN governance_users u ON u.id=m.user_id AND u.realm=p.realm WHERE p.realm=$1 AND p.id=$2 AND p.status='active' AND m.user_id=$3 AND u.status='active' FOR SHARE OF p,m,u`, realm, project, user).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrForbidden
	}
	if err != nil {
		return "", err
	}
	if write && role != "editor" && role != "owner" {
		return "", ErrForbidden
	}
	return role, requireCurrentArtifactRole(ctx, tx, realm, user)
}

func planningOnly(n domain.PlanNode) domain.PlanNode {
	n.Days = 0
	n.Due = ""
	n.Milestone = ""
	return n
}

// Revisions may reschedule dispatched work, but may not retroactively change
// what was executed, its prerequisites, or its evidence contract.
func checkBoundNodes(p domain.ProjectPlan, next domain.PlanSpec) error {
	byID := map[string]domain.PlanNode{}
	for _, n := range next.Nodes {
		byID[n.ID] = n
	}
	for _, n := range p.Spec.Nodes {
		if p.Bindings[n.ID].Task != "" && !reflect.DeepEqual(planningOnly(n), planningOnly(byID[n.ID])) {
			return fmt.Errorf("%w: 已派任务只能调整工期、里程碑或日期", ErrConflict)
		}
	}
	return nil
}

// A proposal must never change the effective commitments used by progress,
// reminders or dispatch. Approval changes the baseline but does not start work.
func amendPlan(p *domain.ProjectPlan, change domain.PlanChange, user, role string) (string, error) {
	if p.Revision != change.Expected {
		return "", ErrConflict
	}
	switch change.Action {
	case "approve", "reject":
		if role != "owner" {
			return "", ErrForbidden
		}
		if p.Pending == nil || p.Active {
			return "", ErrConflict
		}
		proposal := p.Pending
		p.Pending = nil
		if change.Action == "reject" {
			return "退回变更：" + change.Reason, nil
		}
		p.Spec = proposal.Spec
		return "批准变更：" + proposal.Reason, nil
	case "withdraw":
		if p.Pending == nil {
			return "", ErrConflict
		}
		if user != p.Pending.Author {
			return "", ErrForbidden
		}
		p.Pending = nil
		return "撤回变更", nil
	case "pause":
		if user != p.Owner && role != "owner" {
			return "", ErrForbidden
		}
		if !p.Active {
			return "", nil
		}
		p.Active = false
		return "暂停新派单", nil
	}
	// Only the original principal may authorize new work in their name.
	if user != p.Owner {
		return "", ErrForbidden
	}
	if p.Pending != nil {
		return "", fmt.Errorf("%w: 计划变更待审批", ErrConflict)
	}
	switch change.Action {
	case "revise":
		if p.Active {
			return "", fmt.Errorf("%w: 请先暂停派单", ErrConflict)
		}
		if err := checkBoundNodes(*p, change.Spec); err != nil {
			return "", err
		}
		p.Pending = &domain.PlanProposal{Spec: change.Spec, Reason: change.Reason, Author: user}
		return "申请变更：" + change.Reason, nil
	case "start":
		if p.Active {
			return "", nil
		}
		p.Active = true
		return "启动计划", nil
	}
	return "", ErrBadRequest
}

// Check before a room freezes its local draft. This takes no reservation;
// ChangePlan repeats authorization and serializes concurrent submissions.
func (s *Store) CheckPlanEditor(ctx context.Context, realm, project, user string, draft *domain.PlanChange) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = planRole(ctx, tx, realm, project, user, true); err != nil {
		return err
	}
	if draft != nil {
		var conflict bool
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM governance_project_plans p JOIN governance_plan_history h ON h.plan_id=p.id AND h.rev=1
 WHERE p.realm=$1 AND p.project_id=$2 AND p.owner_id=$3 AND p.room_id=$4 AND p.source_id=$5 AND h.spec<>$6::jsonb)`, realm, project, user, draft.Room, draft.Source, draft.Spec).Scan(&conflict)
		if err != nil {
			return err
		}
		if conflict {
			return ErrConflict
		}
	}
	return tx.Commit(ctx)
}

func (s *Store) ChangePlan(ctx context.Context, realm, project, user, id string, change domain.PlanChange) (string, error) {
	if err := change.Validate(); err != nil {
		return "", fmt.Errorf("%w: %v", ErrBadRequest, err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	role, err := planRole(ctx, tx, realm, project, user, true)
	if err != nil {
		return "", err
	}
	rev := 1
	reason := "创建计划"
	if change.Action == "create" {
		tag, err := tx.Exec(ctx, `INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,spec) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(realm,project_id,owner_id,room_id,source_id) DO NOTHING`, id, realm, project, user, change.Room, change.Source, change.Spec)
		if err != nil {
			return "", err
		}
		if tag.RowsAffected() == 0 {
			var same bool
			err = tx.QueryRow(ctx, `SELECT p.id,h.spec=$6::jsonb FROM governance_project_plans p JOIN governance_plan_history h ON h.plan_id=p.id AND h.rev=1 WHERE p.realm=$1 AND p.project_id=$2 AND p.owner_id=$3 AND p.room_id=$4 AND p.source_id=$5`, realm, project, user, change.Room, change.Source, change.Spec).Scan(&id, &same)
			if err != nil {
				return "", err
			}
			if !same {
				return "", fmt.Errorf("%w: 来源已绑定其他版本，请刷新", ErrConflict)
			}
			return id, tx.Commit(ctx)
		}
	} else {
		id = change.ID
		p, err := readPlan(tx.QueryRow(ctx, `SELECT `+planColumns+` FROM governance_project_plans p WHERE realm=$1 AND project_id=$2 AND id=$3 FOR UPDATE`, realm, project, id))
		if err != nil {
			return "", err
		}
		if change.Action == "revise" {
			if err = planBindings(ctx, tx, []*domain.ProjectPlan{&p}, false); err != nil {
				return "", err
			}
		}
		reason, err = amendPlan(&p, change, user, role)
		if err != nil {
			return "", err
		}
		if reason == "" {
			return id, tx.Commit(ctx)
		}
		rev = p.Revision + 1
		if change.Action != "revise" {
			change.Spec = p.Spec
		}
		_, err = tx.Exec(ctx, `UPDATE governance_project_plans SET rev=$2,spec=$3,active=$4,pending=NULLIF($5::jsonb,'null'::jsonb),issues='{}',updated_at=now(),check_at=now() WHERE id=$1`, id, rev, p.Spec, p.Active, p.Pending)
		if err != nil {
			return "", err
		}
		if _, err = tx.Exec(ctx, `DELETE FROM governance_plan_reservations WHERE plan_id=$1`, id); err != nil {
			return "", err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO governance_plan_history(plan_id,rev,spec,author,reason) VALUES($1,$2,$3,$4,$5)`, id, rev, change.Spec, user, reason)
	if err != nil {
		return "", err
	}
	return id, tx.Commit(ctx)
}

func planBindings(ctx context.Context, tx pgx.Tx, plans []*domain.ProjectPlan, cost bool) error {
	if len(plans) == 0 {
		return nil
	}
	ids := []string{}
	byID := map[string]*domain.ProjectPlan{}
	for _, p := range plans {
		ids = append(ids, p.ID)
		byID[p.ID] = p
	}
	amount := "NULL::float8,NULL::float8,NULL::float8,NULL::float8"
	costJoin := ""
	if cost {
		var metered bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass('usage_ledger') AND attname='realm' AND NOT attisdropped)`).Scan(&metered); err != nil {
			return err
		}
		if metered {
			amount = "fees.total, fees.current_run, fees.retries, fees.failed"
			// Aggregate ledger entries once per session. A session spanning multiple
			// attempts is included only in the task total. Cross-task ambiguity
			// prevents attribution entirely. Null means no attributable evidence.
			costJoin = ` LEFT JOIN LATERAL (
 SELECT sum(l.cost_usd)::float8 AS total,
   (sum(l.cost_usd) FILTER (WHERE a.runs=1 AND a.run_id=r.id))::float8 AS current_run,
   (sum(l.cost_usd) FILTER (WHERE a.runs=1 AND a.attempt>1))::float8 AS retries,
   (sum(l.cost_usd) FILTER (WHERE a.runs=1 AND a.state='FAILED'))::float8 AS failed
 FROM (SELECT session_ref, count(*) AS runs, min(id) AS run_id, min(attempt) AS attempt, min(state) AS state
   FROM governance_task_runs WHERE realm=t.realm AND task_id=t.id AND session_ref<>'' GROUP BY session_ref) a
 JOIN usage_ledger l ON l.realm=t.realm AND l.project_id=t.project_id AND l.session_ref=a.session_ref
 WHERE NOT EXISTS (SELECT FROM governance_task_runs other WHERE other.realm=t.realm AND other.session_ref=a.session_ref AND other.task_id<>t.id)
 ) fees ON true `
		}
	}
	rows, err := tx.Query(ctx, `SELECT b.plan_id,b.node_id,t.id,t.state,coalesce(t.business_state,''),coalesce(t.assignee_worker_id,''),coalesce(t.assigned_node_id,''),
 greatest(t.updated_at,r.created_at,u.created_at),coalesce(r.id,''),coalesce(r.attempt,0),b.inputs,`+amount+`,
 CASE WHEN t.state='QUEUED' AND r.state='QUEUED' AND coalesce(t.assigned_node_id,'')='' AND q.run_id IS NOT NULL
   THEN CASE WHEN q.delivered_at IS NOT NULL THEN 'queued' WHEN q.last_error<>'' THEN 'deferred' ELSE 'pending' END
   ELSE '' END,coalesce(q.avoid_node_id,''),
 CASE WHEN t.state='FAILED' AND r.state='FAILED' AND r.failure_kind IN ('node_lost','orphaned','scheduler_failed')
   THEN r.failure_kind ELSE '' END,
 coalesce(q.delivery_attempts,0), r.created_at,
 CASE WHEN q.delivered_at IS NULL AND q.last_error<>'' AND coalesce(q.lease_until<=statement_timestamp(),true)
   THEN q.next_attempt_at END,
 q.delivered_at IS NULL AND coalesce(q.lease_until>statement_timestamp(),false)
 FROM governance_plan_bindings b JOIN governance_project_plans p ON p.id=b.plan_id
 JOIN governance_delegation_tasks t ON t.id=b.task_id AND t.realm=p.realm AND t.project_id=p.project_id
 LEFT JOIN governance_progress_heads h ON h.realm=t.realm AND h.task_id=t.id
 LEFT JOIN governance_task_runs r ON r.id=h.run_id AND r.realm=t.realm AND r.task_id=t.id
 LEFT JOIN governance_task_scheduling q ON q.realm=r.realm AND q.run_id=r.id AND t.scheduler_task_id=r.id AND r.scheduler_task_id=r.id
 LEFT JOIN governance_task_progress u ON u.realm=h.realm AND u.task_id=h.task_id AND u.revision=h.revision AND u.run_id=h.run_id
 `+costJoin+` WHERE b.plan_id=ANY($1)`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, key string
		var b domain.PlanBinding
		if err = rows.Scan(&id, &key, &b.Task, &b.State, &b.Business, &b.Worker, &b.Node, &b.Updated, &b.Run, &b.Attempt, &b.Inputs, &b.Cost, &b.RunCost, &b.RetryCost, &b.FailedCost,
			&b.Scheduling, &b.AvoidNode, &b.FailureKind,
			&b.DeliveryAttempts, &b.QueuedSince, &b.RetryAt, &b.Delivering); err != nil {
			return err
		}
		if b.Scheduling == "" {
			b.QueuedSince, b.RetryAt, b.Delivering = nil, nil, false
		}
		byID[id].Bindings[key] = b
	}
	return rows.Err()
}

// Reuse the delegation list's active user, ancestor, grant and managed
// department predicates in one query. OPA is still checked per visible task.
func restrictPlanBindings(ctx context.Context, tx pgx.Tx, realm, user string, plans []*domain.ProjectPlan) error {
	var ids []string
	for _, p := range plans {
		for _, b := range p.Bindings {
			if b.Task != "" {
				ids = append(ids, b.Task)
			}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	query, args := delegationVisibilityQuery(realm, user, false, true)
	rows, err := tx.Query(ctx, `SELECT visible.id FROM (`+query+` AND t.id=ANY($3)) visible`, append(args, ids)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	allowed := map[string]bool{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			return err
		}
		allowed[id] = true
	}
	if err = rows.Err(); err != nil {
		return err
	}
	for _, p := range plans {
		for key, b := range p.Bindings {
			if b.Task != "" && !allowed[b.Task] {
				p.Bindings[key] = domain.PlanBinding{Restricted: true}
			}
		}
	}
	return nil
}

func (s *Store) ProjectPlans(ctx context.Context, realm, project, user, id, room string, offset int, admin bool) ([]*domain.ProjectPlan, []domain.PlanRevision, string, error) {
	return s.projectPlanPage(ctx, realm, project, user, id, room, offset, admin, 20, true)
}

// A delivery page has up to 64 current runs and 32 attachments per run per
// plan. Do not materialize unrelated plans, prior specifications or metering.
const DeliveryPageSize = 4

func (s *Store) ProjectDeliveryPlans(ctx context.Context, realm, project, user, id, room string, offset int, admin bool) ([]*domain.ProjectPlan, []domain.PlanRevision, string, error) {
	return s.projectPlanPage(ctx, realm, project, user, id, room, offset, admin, DeliveryPageSize, false)
}

func (s *Store) projectPlanPage(ctx context.Context, realm, project, user, id, room string, offset int, admin bool, limit int, details bool) ([]*domain.ProjectPlan, []domain.PlanRevision, string, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return nil, nil, "", err
	}
	defer tx.Rollback(ctx)
	role, err := planRole(ctx, tx, realm, project, user, false)
	if err != nil {
		return nil, nil, "", err
	}
	rows, err := tx.Query(ctx, `SELECT `+planColumns+` FROM governance_project_plans p WHERE realm=$1 AND project_id=$2 AND ($3='' OR id=$3) AND ($4='' OR (room_id=$4 AND owner_id=$5)) ORDER BY id LIMIT $7 OFFSET $6`, realm, project, id, room, user, offset, limit+1)
	if err != nil {
		return nil, nil, "", err
	}
	plans, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*domain.ProjectPlan, error) { p, e := readPlan(row); return &p, e })
	if err != nil {
		return nil, nil, "", err
	}
	if err = planBindings(ctx, tx, plans, details); err != nil {
		return nil, nil, "", err
	}
	if !admin {
		if err = restrictPlanBindings(ctx, tx, realm, user, plans); err != nil {
			return nil, nil, "", err
		}
	}
	var history []domain.PlanRevision
	if details && id != "" && len(plans) > 0 {
		rows, err = tx.Query(ctx, `SELECT rev,spec,author,reason,at FROM governance_plan_history WHERE plan_id=$1 AND (rev=1 OR rev>$2::bigint-50) ORDER BY rev DESC`, id, plans[0].Revision)
		if err != nil {
			return nil, nil, "", err
		}
		history, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (domain.PlanRevision, error) {
			var h domain.PlanRevision
			err := row.Scan(&h.Revision, &h.Spec, &h.Author, &h.Reason, &h.At)
			return h, err
		})
		if err != nil {
			return nil, nil, "", err
		}
	}
	return plans, history, role, tx.Commit(ctx)
}
