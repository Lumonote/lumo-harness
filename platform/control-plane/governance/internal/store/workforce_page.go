package store

import (
	"context"
	_ "embed"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

//go:embed progress_facts.sql
var progressFactsDDL string

// WorkforceQuery is created after the endpoint's realm role check. The store
// checks both task and project visibility. OPA may further narrow the result.
type WorkforceQuery struct {
	Realm, UserID, Scope, Cursor string
	Admin                        bool
	Limit                        int
	Filter                       domain.WorkforceProgressFilter
	Authorize                    func(projectID, taskID string) (bool, error)
}

// Compute time-sensitive flags at the fixed transaction timestamp. The
// progress head moves on append, so historical attempts and text payloads
// need not participate in the common dashboard scan.
const workforceMeasures = `WITH facts AS (
 SELECT t.id,t.created_at,t.project_id,
 CASE WHEN t.assignee_worker_id LIKE 'agent:%' THEN 'agent'
      WHEN t.assignee_user_id<>'' OR t.assignee_worker_id LIKE 'user:%' THEN 'employee'
      ELSE 'unassigned' END AS kind,
 t.state IN ('ASSIGNED','QUEUED','RUNNING','CANCELLING') AS active,
 coalesce(t.business_state,'') NOT IN ('DONE','ARCHIVED') AS open,
 coalesce(t.business_state,'')='DONE' AS accepted,
 coalesce(t.business_state,'') IN ('VERIFYING','IN_REVIEW') AS awaiting_review,
 (t.state='BLOCKED' OR coalesce(h.checkpoint_status,'')='blocked') AS blocked,
 coalesce(h.checkpoint_status,'')='at_risk' AS at_risk,
 (coalesce(h.due_at<now(),false) OR coalesce(d.reminder>0 AND d.due<>'' AND
     d.due<to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD'),false)) AS overdue,
 CASE WHEN d.reminder>0 THEN greatest(t.updated_at,h.run_created_at,h.checkpoint_at)<=now()-d.reminder * interval '1 hour'
 ELSE t.state IN ('ASSIGNED','QUEUED','RUNNING','CANCELLING') AND
     coalesce(h.checkpoint_at,h.run_created_at,t.created_at)<=now()-interval '24 hours' END AS stale
`

const workforceSources = ` FROM governance_delegation_tasks t
 LEFT JOIN governance_progress_heads h ON h.realm=t.realm AND h.task_id=t.id
 LEFT JOIN (
   SELECT b.task_id,plan.realm,(plan.spec->>'reminder_hours')::int AS reminder,n.item->>'due' AS due
   FROM governance_plan_bindings b JOIN governance_project_plans plan ON plan.id=b.plan_id
   LEFT JOIN LATERAL jsonb_array_elements(plan.spec->'nodes') AS n(item) ON n.item->>'id'=b.node_id
   WHERE plan.realm=$1
 ) d ON d.task_id=h.task_id AND d.realm=h.realm
`

func (q WorkforceQuery) filteredSQL(projects bool) (string, []any) {
	where, args := delegationVisibilityPredicate(q.Realm, q.UserID, q.Scope == "all" && q.Admin, q.Scope == "department")
	bind := func(v any) string { args = append(args, v); return fmt.Sprintf("$%d", len(args)) }
	if q.Filter.ProjectID != "" {
		where += " AND t.project_id=" + bind(q.Filter.ProjectID)
	}
	// A standalone governance installation may not have the project service's
	// tables yet. In that case only unscoped tasks can pass the project gate.
	if projects {
		where += ` AND (t.project_id='' OR EXISTS(SELECT FROM projects p WHERE p.id=t.project_id AND p.realm=t.realm
  AND p.status='active' AND (` + bind(q.Admin) + `::boolean OR EXISTS(SELECT FROM project_members m
  WHERE m.project_id=p.id AND m.user_id=` + bind(q.UserID) + `))))`
	} else {
		where += " AND t.project_id=''"
	}
	sql := workforceMeasures
	joins := ""
	if q.Filter.Query != "" {
		sql += `,concat_ws(E'\n',t.id,t.title,coalesce(u.display_name,nullif(t.assignee_worker_id,''),''),
  t.assignee_user_id,t.assignee_worker_id,p.payload->>'summary',p.payload->>'next_step',p.payload->>'blocked_reason') AS searchable`
		joins = ` LEFT JOIN governance_users u ON u.realm=t.realm AND u.id=t.assignee_user_id
  LEFT JOIN governance_task_progress p ON p.realm=h.realm AND p.task_id=h.task_id AND p.run_id=h.run_id AND p.revision=h.revision`
	}
	sql += workforceSources + joins + where + `), filtered AS (SELECT * FROM facts WHERE true`
	if q.Filter.WorkerKind != "all" {
		sql += " AND kind=" + bind(q.Filter.WorkerKind)
	}
	switch q.Filter.Risk {
	case "accepted", "active", "awaiting_review":
		sql += " AND " + q.Filter.Risk
	case "overdue", "blocked", "stale", "at_risk":
		sql += " AND open AND " + q.Filter.Risk
	}
	if q.Filter.Query != "" {
		// An ASCII-only SQL prefilter is exact in the C locale. Preserve Go's
		// Unicode folding for all other rows, including databases using LC_CTYPE=C.
		sql += ` AND (octet_length(searchable)>char_length(searchable) OR strpos(lower(searchable COLLATE "C"),` + bind(q.Filter.Query) + `)>0)`
	}
	return sql + ") ", args
}

func (s *Store) ReadWorkforcePage(ctx context.Context, q WorkforceQuery) (WorkforceProgressPage, error) {
	page := WorkforceProgressPage{SummaryScope: "filtered_scope", Items: []domain.WorkforceProgressItem{}, ByWorkerKind: map[string]domain.WorkforceProgressSummary{"agent": {}, "employee": {}, "unassigned": {}}}
	if q.Limit < 1 || q.Limit > 200 || (q.Scope != "mine" && q.Scope != "department" && q.Scope != "all") {
		return page, ErrBadRequest
	}
	q.Filter.Normalize()
	boundary, identity, err := workforceBoundary(q.Realm, q.UserID, q.Scope, q.Filter, q.Cursor)
	if err != nil {
		return page, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return page, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var now time.Time
	var projects bool
	if err = tx.QueryRow(ctx, `SELECT now(),to_regclass('projects') IS NOT NULL AND to_regclass('project_members') IS NOT NULL`).Scan(&now, &projects); err != nil {
		return page, err
	}
	sql, args := q.filteredSQL(projects)
	var ids []string
	if q.Authorize == nil && q.Filter.Query == "" {
		ids, err = page.aggregateIDs(ctx, tx, sql, args, boundary, q.Limit)
	} else {
		ids, err = page.authorizedIDs(ctx, tx, sql, args, boundary, q)
	}
	if err != nil {
		return page, err
	}
	if len(ids) > 0 {
		rows, err := tx.Query(ctx, delegationSelect+` WHERE t.realm=$1 AND t.id=ANY($2) ORDER BY t.created_at DESC,t.id COLLATE "C" DESC`, q.Realm, ids[:min(q.Limit, len(ids))])
		if err != nil {
			return page, err
		}
		tasks, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (domain.DelegatedTask, error) {
			var task domain.DelegatedTask
			err := scanDelegatedTask(row, &task)
			return task, err
		})
		if err != nil {
			return page, err
		}
		if len(ids) > q.Limit {
			last := tasks[len(tasks)-1]
			page.NextCursor = encodeWorkforceCursor(identity, last.CreatedAt, last.ID)
		}
		page.Items, err = taskProgressItems(ctx, tx, q.Realm, tasks, now)
		if err != nil {
			return page, err
		}
	}
	return page, tx.Commit(ctx)
}

func (p *WorkforceProgressPage) aggregateIDs(ctx context.Context, tx pgx.Tx, sql string, args []any, boundary delegationCursor, limit int) ([]string, error) {
	rows, err := tx.Query(ctx, sql+`SELECT kind,count(*),count(*) FILTER (WHERE active),count(*) FILTER (WHERE accepted),
 count(*) FILTER (WHERE awaiting_review),count(*) FILTER (WHERE open AND blocked),count(*) FILTER (WHERE open AND overdue),
 count(*) FILTER (WHERE open AND stale),count(*) FILTER (WHERE open AND at_risk) FROM filtered GROUP BY kind`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var group domain.WorkforceProgressSummary
		var kind string
		if err := rows.Scan(&kind, &group.Total, &group.Active, &group.Accepted, &group.AwaitingReview, &group.Blocked, &group.Overdue, &group.Stale, &group.AtRisk); err != nil {
			return nil, err
		}
		p.ByWorkerKind[kind] = group
		p.Summary.Total += group.Total
		p.Summary.Active += group.Active
		p.Summary.Accepted += group.Accepted
		p.Summary.AwaitingReview += group.AwaitingReview
		p.Summary.Blocked += group.Blocked
		p.Summary.Overdue += group.Overdue
		p.Summary.Stale += group.Stale
		p.Summary.AtRisk += group.AtRisk
	}
	if err := rows.Err(); err != nil || p.Summary.Total == 0 {
		return nil, err
	}
	sql += "SELECT id FROM filtered"
	if boundary.ID != "" {
		sql += fmt.Sprintf(` WHERE (created_at,id COLLATE "C")<($%d,$%d)`, len(args)+1, len(args)+2)
		args = append(args, boundary.Created, boundary.ID)
	}
	sql += fmt.Sprintf(` ORDER BY created_at DESC,id COLLATE "C" DESC LIMIT $%d`, len(args)+1)
	rows, err = tx.Query(ctx, sql, append(args, limit+1)...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// External policy decisions depend on the individual task ID. Stream only
// matching measures and retain at most limit+1 keys while counting the full
// authorized scope. No database checkout is needed inside the callback.
func (p *WorkforceProgressPage) authorizedIDs(ctx context.Context, tx pgx.Tx, sql string, args []any, boundary delegationCursor, q WorkforceQuery) ([]string, error) {
	sql += `SELECT id,created_at,project_id,kind,active,accepted,awaiting_review,open AND blocked,
 open AND overdue,open AND stale,open AND at_risk`
	if q.Filter.Query != "" {
		sql += ",searchable"
	} else {
		sql += ",''"
	}
	rows, err := tx.Query(ctx, sql+` FROM filtered ORDER BY created_at DESC,id COLLATE "C" DESC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0, q.Limit+1)
	var f workforceFact
	var searchable string
	for rows.Next() {
		err = rows.Scan(&f.id, &f.created, &f.project, &f.kind, &f.active, &f.accepted, &f.review, &f.blocked, &f.overdue, &f.stale, &f.risk, &searchable)
		if err != nil {
			return nil, err
		}
		if q.Filter.Query != "" && !strings.Contains(strings.ToLower(searchable), q.Filter.Query) {
			continue
		}
		if q.Authorize != nil {
			ok, err := q.Authorize(f.project, f.id)
			if err != nil {
				return nil, err
			}
			if !ok {
				continue
			}
		}
		ids = p.observeFact(f, ids, boundary, q.Limit)
	}
	return ids, rows.Err()
}

type workforceFact struct {
	id, project, kind                                       string
	created                                                 time.Time
	active, accepted, review, blocked, overdue, stale, risk bool
}

func (p *WorkforceProgressPage) observeFact(f workforceFact, ids []string, boundary delegationCursor, limit int) []string {
	group := p.ByWorkerKind[f.kind]
	for _, summary := range []*domain.WorkforceProgressSummary{&p.Summary, &group} {
		summary.Total++
		if f.active {
			summary.Active++
		}
		if f.accepted {
			summary.Accepted++
		}
		if f.review {
			summary.AwaitingReview++
		}
		if f.blocked {
			summary.Blocked++
		}
		if f.overdue {
			summary.Overdue++
		}
		if f.stale {
			summary.Stale++
		}
		if f.risk {
			summary.AtRisk++
		}
	}
	p.ByWorkerKind[f.kind] = group
	if len(ids) <= limit && (boundary.ID == "" || f.created.Before(boundary.Created) || f.created.Equal(boundary.Created) && f.id < boundary.ID) {
		ids = append(ids, f.id)
	}
	return ids
}
