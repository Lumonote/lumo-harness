package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

const taskAuthorityAncestors = `WITH RECURSIVE a AS (
 SELECT id,requester_user_id,assignee_user_id,intent_contract->>'parent_task_id' parent,ARRAY[id] visited
 FROM governance_delegation_tasks WHERE realm=$1 AND id=$2
 UNION ALL SELECT t.id,t.requester_user_id,t.assignee_user_id,t.intent_contract->>'parent_task_id',a.visited||t.id
 FROM governance_delegation_tasks t JOIN a ON t.realm=$1 AND t.id=a.parent WHERE NOT t.id=ANY(a.visited)
) `

// This predicate is shared by the explanation and action check. It reads the
// current primary department and wall clock, including after lock contention.
const taskGrantSubject = `((g.subject_type='user' AND g.subject_id=$3) OR
 (g.subject_type='department' AND EXISTS (
 SELECT 1 FROM governance_users u
 JOIN governance_departments ud ON ud.realm=u.realm AND ud.id=u.primary_dept_id AND ud.status='active'
 JOIN governance_departments gd ON gd.realm=g.realm AND gd.id=g.subject_id AND gd.status='active'
 WHERE u.realm=$1 AND u.id=$3 AND u.status='active'
 AND (ud.id=gd.id OR (g.include_children AND left(ud.path,length(gd.path))=gd.path)))))`

func taskActionAllowed(ctx context.Context, q receiptQuerier, realm, taskID, actor, action string) (bool, error) {
	if action != "review" && action != "publish" {
		return false, ErrBadRequest
	}
	var allowed bool
	err := q.QueryRow(ctx, taskAuthorityAncestors+`SELECT
 EXISTS(SELECT 1 FROM governance_users WHERE realm=$1 AND id=$3 AND status='active')
 AND EXISTS(SELECT 1 FROM a WHERE a.requester_user_id=$3 OR EXISTS(
 SELECT 1 FROM governance_task_collaborators g WHERE g.realm=$1 AND g.task_id=a.id
 AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp()) AND $4=ANY(g.actions)
 AND `+taskGrantSubject+`))`, realm, taskID, actor, action).Scan(&allowed)
	return allowed, err
}

func authorizeTaskActionTx(ctx context.Context, tx pgx.Tx, realm, taskID, actor, action string, admin bool) error {
	if action != "review" && action != "publish" {
		return ErrBadRequest
	}
	if err := authorizeCollaborationTx(ctx, tx, realm, taskID, actor, admin, false); err != nil {
		return err
	}
	if action == "review" {
		var responsible bool
		if err := tx.QueryRow(ctx, `SELECT COALESCE(assignee_user_id=$3,false) OR COALESCE(assignee_worker_id='user:'||$3,false)
 FROM governance_delegation_tasks WHERE realm=$1 AND id=$2`, realm, taskID, actor).Scan(&responsible); err != nil {
			return err
		}
		if responsible {
			return fmt.Errorf("%w: task responsibility and acceptance must be independent", ErrForbidden)
		}
	}
	if admin {
		return nil
	}
	allowed, err := taskActionAllowed(ctx, tx, realm, taskID, actor, action)
	if err != nil {
		return err
	}
	if !allowed {
		return fmt.Errorf("%w: explicit task %s authority required", ErrForbidden, action)
	}
	return nil
}

func (s *Store) TaskActionAllowed(ctx context.Context, realm, taskID, actor, action string, admin bool) (bool, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	if err = authorizeTaskActionTx(ctx, tx, realm, taskID, actor, action, admin); err != nil {
		if errors.Is(err, ErrForbidden) {
			return false, nil
		}
		return false, err
	}
	return true, tx.Commit(ctx)
}

func (s *Store) TaskAuthoritySources(ctx context.Context, realm, taskID, actor string) ([]domain.TaskAuthoritySource, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	admin, err := currentTaskAdmin(ctx, tx, realm, actor)
	if err != nil {
		return nil, err
	}
	if err = authorizeCollaborationTx(ctx, tx, realm, taskID, actor, admin, false); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, taskAuthorityAncestors+`
 SELECT a.id,'user',$3,'contributor',CASE WHEN a.requester_user_id=$3 THEN ARRAY['review','publish'] ELSE '{}'::text[] END,
 CASE WHEN a.requester_user_id=$3 THEN 'requester' ELSE 'assignee' END,'',NULL::timestamptz
 FROM a WHERE (a.requester_user_id=$3 OR a.assignee_user_id=$3)
 AND EXISTS(SELECT 1 FROM governance_users WHERE realm=$1 AND id=$3 AND status='active')
 UNION ALL
 SELECT a.id,g.subject_type,g.subject_id,g.access,g.actions,g.source,g.reason,g.expires_at
 FROM a JOIN governance_task_collaborators g ON g.realm=$1 AND g.task_id=a.id
 WHERE (g.expires_at IS NULL OR g.expires_at>clock_timestamp()) AND `+taskGrantSubject+`
 AND EXISTS(SELECT 1 FROM governance_users WHERE realm=$1 AND id=$3 AND status='active')
 UNION ALL
 SELECT a.id,'department',managed.id,'viewer','{}'::text[],'department-manager','',ur.expires_at
 FROM a JOIN governance_departments managed ON managed.realm=$1 AND managed.manager_user_id=$3 AND managed.status='active'
 JOIN governance_user_roles ur ON ur.realm=$1 AND ur.user_id=$3 AND ur.role_id='dept_manager' AND (ur.expires_at IS NULL OR ur.expires_at>clock_timestamp())
 JOIN governance_roles role ON role.realm=ur.realm AND role.id=ur.role_id AND role.status='active'
 WHERE EXISTS(SELECT 1 FROM governance_users participant
 JOIN governance_departments dept ON dept.realm=participant.realm AND dept.id=participant.primary_dept_id AND dept.status='active'
 WHERE participant.realm=$1 AND participant.id IN (a.requester_user_id,a.assignee_user_id)
 AND (dept.id=managed.id OR left(dept.path,length(managed.path))=managed.path))
 UNION ALL
 SELECT $2,'role',r.id,'contributor',ARRAY['review','publish'],'realm-administrator','',ur.expires_at
 FROM governance_user_roles ur JOIN governance_roles r ON r.realm=ur.realm AND r.id=ur.role_id AND r.status='active'
 WHERE ur.realm=$1 AND ur.user_id=$3 AND r.id IN ('platform_admin','realm_admin','admin')
 AND (ur.expires_at IS NULL OR ur.expires_at>clock_timestamp())
 ORDER BY 1,2,3,6`, realm, taskID, actor)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.TaskAuthoritySource{}
	for rows.Next() {
		var item domain.TaskAuthoritySource
		if err = rows.Scan(&item.TaskID, &item.SubjectType, &item.SubjectID, &item.Access, &item.Actions, &item.Source, &item.Reason, &item.ExpiresAt); err != nil {
			return nil, err
		}
		item.Inherited = item.TaskID != taskID
		out = append(out, item)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	return out, tx.Commit(ctx)
}

func currentTaskAdmin(ctx context.Context, tx pgx.Tx, realm, actor string) (bool, error) {
	err := requireCurrentRolePolicyAdmin(ctx, tx, realm, actor)
	if errors.Is(err, ErrForbidden) {
		return false, nil
	}
	return err == nil, err
}

// Internal transitions recheck the effective task authority inside their write
// transaction. Closing a task never delegates the execution's independent proof.
func authorizeTaskTransitionTx(ctx context.Context, tx pgx.Tx, realm, taskID, actor, event string) error {
	admin, err := currentTaskAdmin(ctx, tx, realm, actor)
	if err != nil {
		return err
	}
	if event == "complete" || event == "reject" || event == "archive" {
		return authorizeTaskActionTx(ctx, tx, realm, taskID, actor, "review", admin)
	}
	return authorizeCollaborationTx(ctx, tx, realm, taskID, actor, admin, true)
}
