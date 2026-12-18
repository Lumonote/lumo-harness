package store

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

//go:embed manager_notices.sql
var managerNoticesDDL string

type ReportNotice struct {
	Project   string    `json:"project"`
	Selected  string    `json:"selected"`
	Generated time.Time `json:"generated"`
}

func notifyReport(ctx context.Context, tx pgx.Tx, realm, project string, slot domain.ReportSlot, audience string) error {
	if audience == "" {
		return nil
	}
	_, err := tx.Exec(ctx, `INSERT INTO governance_report_inbox(realm,project_id,kind,period,user_id,owners_only)
 SELECT $1,$2,$3,$4::date,u.id,$5 FROM project_members m JOIN governance_users u ON u.id=m.user_id AND u.realm=$1
 WHERE m.project_id=$2 AND u.status='active' AND (NOT $5 OR m.role='owner') ON CONFLICT DO NOTHING`,
		realm, project, slot.Kind, slot.At, audience == "owners")
	return err
}

func (s *Store) ReportNotices(ctx context.Context, realm, user string) ([]ReportNotice, error) {
	var ready bool
	if err := s.pool.QueryRow(ctx, `SELECT to_regclass('projects') IS NOT NULL AND to_regclass('project_members') IS NOT NULL
 AND EXISTS(SELECT FROM governance_report_inbox WHERE realm=$1 AND user_id=$2)`, realm, user).Scan(&ready); err != nil || !ready {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT n.project_id,n.kind||':'||to_char(n.period,'YYYY-MM-DD'),r.generated_at
 FROM governance_report_inbox n JOIN governance_project_reports r USING(realm,project_id,kind,period)
 JOIN projects p ON p.realm=n.realm AND p.id=n.project_id AND p.status='active'
 JOIN project_members m ON m.project_id=n.project_id AND m.user_id=n.user_id
 JOIN governance_users u ON u.id=m.user_id AND u.realm=n.realm AND u.status='active'
 WHERE n.realm=$1 AND n.user_id=$2 AND (NOT n.owners_only OR m.role='owner')
 ORDER BY n.created_at DESC,n.project_id,n.period DESC,n.kind LIMIT 50`, realm, user)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[ReportNotice])
}

var ErrOwnerReview = fmt.Errorf("%w: project owner must review repeated failure", ErrConflict)

// Check inside createNextTaskRun under the current task and attempt locks.
// This can only narrow admission. No approval overrides stop/effect checks.
func requireOwnerReview(ctx context.Context, tx pgx.Tx, t domain.DelegatedTask, current domain.TaskRun) error {
	if current.Attempt < 2 || t.ProjectID == "" || current.State != domain.DelegationFailed {
		return nil
	}
	var rev int
	err := tx.QueryRow(ctx, `SELECT w.rev FROM governance_project_watch w
 JOIN governance_project_plans p ON p.realm=w.realm AND p.project_id=w.project_id
 JOIN governance_plan_bindings b ON b.plan_id=p.id
 WHERE w.realm=$1 AND w.project_id=$2 AND b.task_id=$3 AND w.next_at IS NOT NULL
 AND w.settings->>'review_repeat'='true' FOR SHARE OF w`, t.Realm, t.ProjectID, t.ID).Scan(&rev)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var owner string
	err = tx.QueryRow(ctx, `SELECT owner_id FROM governance_recovery_approvals WHERE realm=$1 AND project_id=$2
 AND run_id=$3 AND settings_rev=$4 AND approved_at>clock_timestamp()-interval '24 hours' FOR SHARE`, t.Realm, t.ProjectID, current.ID, rev).Scan(&owner)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrOwnerReview
	}
	if err != nil {
		return err
	}
	role, err := planRole(ctx, tx, t.Realm, t.ProjectID, owner, false)
	if errors.Is(err, ErrForbidden) || err == nil && role != "owner" {
		return ErrOwnerReview
	}
	return err
}

// Only an owner with present task visibility can issue or revoke a short-lived
// decision. A different attempt or policy revision always needs a new decision.
func (s *Store) ReviewRecovery(ctx context.Context, realm, project, user string, c domain.PlanChange, admin bool) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		role, err := planRole(ctx, tx, realm, project, user, true)
		if err != nil {
			return err
		}
		if role != "owner" {
			return ErrForbidden
		}
		query, args := delegationVisibilityQuery(realm, user, admin, true)
		var visible bool
		err = tx.QueryRow(ctx, fmt.Sprintf("SELECT EXISTS(SELECT FROM (%s AND t.id=$%d AND t.project_id=$%d) v)", query, len(args)+1, len(args)+2), append(args, c.TaskID, project)...).Scan(&visible)
		if err != nil {
			return err
		}
		if !visible {
			return ErrForbidden
		}
		var revision int
		err = tx.QueryRow(ctx, `SELECT w.rev FROM governance_project_watch w
 JOIN governance_project_plans p ON p.project_id=w.project_id AND p.realm=w.realm
 JOIN governance_plan_bindings b ON b.plan_id=p.id
 JOIN governance_delegation_tasks t ON t.id=b.task_id AND t.realm=p.realm AND t.project_id=p.project_id
 JOIN governance_progress_heads h ON h.realm=t.realm AND h.task_id=t.id
 JOIN governance_task_runs r ON r.id=h.run_id AND r.realm=t.realm AND r.task_id=t.id
 WHERE w.realm=$1 AND w.project_id=$2 AND w.next_at IS NOT NULL AND w.settings->>'review_repeat'='true'
 AND t.id=$3 AND r.id=$4 AND t.state='FAILED' AND r.state='FAILED' AND r.attempt>=2
 FOR UPDATE OF t FOR SHARE OF w,r`, realm, project, c.TaskID, c.RunID).Scan(&revision)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && revision != c.Expected {
			return ErrConflict
		}
		if err != nil {
			return err
		}
		switch c.Action {
		case "approve_recovery":
			_, err = tx.Exec(ctx, `INSERT INTO governance_recovery_approvals(realm,project_id,run_id,settings_rev,owner_id)
 VALUES($1,$2,$3,$4,$5) ON CONFLICT(realm,project_id,run_id) DO UPDATE SET settings_rev=excluded.settings_rev,owner_id=excluded.owner_id,approved_at=excluded.approved_at`, realm, project, c.RunID, revision, user)
		case "revoke_recovery":
			_, err = tx.Exec(ctx, `DELETE FROM governance_recovery_approvals WHERE realm=$1 AND project_id=$2 AND run_id=$3`, realm, project, c.RunID)
		default:
			return ErrBadRequest
		}
		if err != nil {
			return err
		}
		payload, _ := json.Marshal(map[string]any{"run_id": c.RunID, "settings_rev": revision})
		return insertTaskAudit(ctx, tx, c.TaskID, c.Action, user, payload)
	})
}

type RecoveryReview struct {
	Run     string `json:"run"`
	Attempt int    `json:"attempt"`
	Granted bool   `json:"granted"`
}

func recoveryReviews(ctx context.Context, tx pgx.Tx, realm, project string, rev int) (map[string]RecoveryReview, error) {
	rows, err := tx.Query(ctx, `SELECT t.id,r.id,r.attempt,coalesce(a.settings_rev=$3 AND a.approved_at>clock_timestamp()-interval '24 hours'
 AND m.role='owner' AND u.status='active',false)
 FROM governance_delegation_tasks t JOIN governance_plan_bindings b ON b.task_id=t.id
 JOIN governance_progress_heads h ON h.realm=t.realm AND h.task_id=t.id
 JOIN governance_task_runs r ON r.id=h.run_id AND r.realm=t.realm AND r.task_id=t.id
 LEFT JOIN governance_recovery_approvals a ON a.run_id=r.id AND a.realm=t.realm AND a.project_id=t.project_id
 LEFT JOIN project_members m ON m.project_id=t.project_id AND m.user_id=a.owner_id
 LEFT JOIN governance_users u ON u.id=m.user_id AND u.realm=t.realm
 WHERE t.realm=$1 AND t.project_id=$2 AND t.state='FAILED' AND r.state='FAILED' AND r.attempt>=2`, realm, project, rev)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]RecoveryReview{}
	for rows.Next() {
		var task string
		var v RecoveryReview
		if err = rows.Scan(&task, &v.Run, &v.Attempt, &v.Granted); err != nil {
			return nil, err
		}
		result[task] = v
	}
	return result, rows.Err()
}
