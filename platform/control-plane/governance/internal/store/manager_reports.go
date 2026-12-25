package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

type ManagerReport struct {
	Reviews   map[string]RecoveryReview `json:"-"`
	Watch     ProjectWatch              `json:"watch"`
	Role      string                    `json:"role"`
	Reports   []string                  `json:"reports"`
	Selected  string                    `json:"selected"`
	Generated *time.Time                `json:"generated,omitempty"`
	Facts     []domain.InspectionFact   `json:"-"`
	Titles    map[string]string         `json:"-"`
}

// Calendars have no task counts. Even immutable period facts must pass
// today's membership, delegation visibility and server policy before use.
func (s *Store) ManagerReport(ctx context.Context, realm, project, user, selected string, admin bool) (ManagerReport, error) {
	out := ManagerReport{Reports: []string{}, Selected: selected, Titles: map[string]string{}}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	out.Role, err = planRole(ctx, tx, realm, project, user, false)
	if err != nil {
		return out, err
	}
	err = out.Watch.scan(tx.QueryRow(ctx, `SELECT `+watchColumns+` FROM governance_project_watch WHERE realm=$1 AND project_id=$2`, realm, project))
	if errors.Is(err, pgx.ErrNoRows) {
		out.Watch.Settings = domain.DefaultManagerSettings()
	} else if err != nil {
		return out, err
	}
	if selected == "config" {
		return out, tx.Commit(ctx)
	}
	const reportKey = `kind||':'||to_char(period,'YYYY-MM-DD')`
	rows, err := tx.Query(ctx, `SELECT `+reportKey+` FROM governance_project_reports WHERE realm=$1 AND project_id=$2 ORDER BY period DESC,kind`, realm, project)
	if err != nil {
		return out, err
	}
	out.Reports, err = pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return out, err
	}
	if selected == "latest" {
		if out.Role == "owner" && out.Watch.Settings.Enabled && out.Watch.Settings.ReviewRepeat {
			out.Reviews, err = recoveryReviews(ctx, tx, realm, project, out.Watch.Settings.Revision)
			if err != nil {
				return out, err
			}
		}
		out.Generated = out.Watch.Checked
		if out.Generated == nil {
			return out, tx.Commit(ctx)
		}
		rows, err = tx.Query(ctx, `SELECT fact FROM governance_project_inspections WHERE realm=$1 AND project_id=$2`, realm, project)
		if err != nil {
			return out, err
		}
		out.Facts, err = pgx.CollectRows(rows, pgx.RowTo[domain.InspectionFact])
	} else {
		err = tx.QueryRow(ctx, `SELECT generated_at,facts FROM governance_project_reports WHERE realm=$1 AND project_id=$2 AND `+reportKey+`=$3`, realm, project, selected).Scan(&out.Generated, &out.Facts)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	ids := make([]string, len(out.Facts))
	for j, f := range out.Facts {
		ids[j] = f.Task
	}
	if len(ids) > 0 {
		query, args := delegationVisibilityQuery(realm, user, admin, true)
		query += fmt.Sprintf(` AND t.project_id=$%d AND t.id=ANY($%d)`, len(args)+1, len(args)+2)
		rows, err = tx.Query(ctx, `SELECT id,title FROM (`+query+`) authorized`, append(args, project, ids)...)
		if err != nil {
			return out, err
		}
		for rows.Next() {
			var task, title string
			if err = rows.Scan(&task, &title); err != nil {
				rows.Close()
				return out, err
			}
			out.Titles[task] = title
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return out, err
		}
	}
	return out, tx.Commit(ctx)
}

// This is an annotation on an already authorized inbox, not a new access path.
func (s *Store) ManagerEscalations(ctx context.Context, realm, user string, items []domain.WorkforceProgressItem) (map[string]time.Time, error) {
	live := map[string]domain.WorkforceProgressItem{}
	ids := []string{}
	for _, i := range items {
		if i.Task.ProjectID != "" && i.Run != nil && domain.InspectionRisk(i) != "" {
			live[i.Task.ID] = i
			ids = append(ids, i.Task.ID)
		}
	}
	alerts := map[string]time.Time{}
	if len(ids) == 0 {
		return alerts, nil
	}
	var available bool
	if err := s.pool.QueryRow(ctx, `SELECT to_regclass('projects') IS NOT NULL AND EXISTS(
 SELECT FROM pg_attribute WHERE attrelid=to_regclass('project_members') AND attname='role' AND NOT attisdropped)`).Scan(&available); err != nil || !available {
		return alerts, err
	}
	rows, err := s.pool.Query(ctx, `SELECT i.project_id,i.fact FROM governance_project_inspections i
  JOIN governance_project_watch w USING(realm,project_id)
  JOIN projects p ON p.realm=i.realm AND p.id=i.project_id AND p.status='active'
  JOIN project_members m ON m.project_id=p.id AND m.role='owner' AND m.user_id=$2
  WHERE i.realm=$1 AND i.task_id=ANY($3) AND w.next_at IS NOT NULL AND i.fact->>'escalated'='true'`, realm, user, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var f domain.InspectionFact
		var project string
		if err = rows.Scan(&project, &f); err != nil {
			return nil, err
		}
		if i, ok := live[f.Task]; ok && i.Task.ProjectID == project && i.Run.ID == f.Run && f.Since != nil && f.Risk == domain.InspectionRisk(i) {
			alerts[f.Task] = *f.Since
		}
	}
	return alerts, rows.Err()
}
