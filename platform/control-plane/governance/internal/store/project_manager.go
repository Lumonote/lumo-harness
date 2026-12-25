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

//go:embed project_operations.sql
var projectOperationsDDL string

type ProjectWatch struct {
	Settings domain.ManagerSettings `json:"settings"`
	Checked  *time.Time             `json:"checked,omitempty"`
	Next     *time.Time             `json:"next,omitempty"`
	Failed   *time.Time             `json:"failed,omitempty"`
	changed  time.Time
}

const watchColumns = `settings,changed_at,checked_at,next_at,failed_at`

func (w *ProjectWatch) scan(row rowScanner) error {
	return row.Scan(&w.Settings, &w.changed, &w.Checked, &w.Next, &w.Failed)
}

func (s *Store) ConfigureManager(ctx context.Context, realm, project, user string, cfg domain.ManagerSettings) (ProjectWatch, error) {
	var w ProjectWatch
	if !cfg.Valid() {
		return w, fmt.Errorf("%w: 请核对巡检周期、风险升级时限和报告时间", ErrBadRequest)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return w, err
	}
	defer tx.Rollback(ctx)
	role, err := planRole(ctx, tx, realm, project, user, true)
	if err != nil {
		return w, err
	}
	if role != "owner" {
		return w, ErrForbidden
	}
	cfg.Revision++
	if cfg.Revision == 1 {
		err = w.scan(tx.QueryRow(ctx, `INSERT INTO governance_project_watch(realm,project_id,rev,settings,updated_by,next_at)
   VALUES($1,$2,1,$3,$4,CASE WHEN $5 THEN now() END) ON CONFLICT DO NOTHING RETURNING `+watchColumns, realm, project, cfg, user, cfg.Enabled))
	} else {
		err = w.scan(tx.QueryRow(ctx, `UPDATE governance_project_watch SET rev=rev+1,settings=$3,updated_by=$4,
   changed_at=clock_timestamp(),next_at=CASE WHEN $5 THEN clock_timestamp() END,failed_at=NULL,
   checked_at=CASE WHEN $5 THEN checked_at END WHERE realm=$1 AND project_id=$2 AND rev=$6 RETURNING `+watchColumns, realm, project, cfg, user, cfg.Enabled, cfg.Revision-1))
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return w, ErrConflict
	}
	if err != nil {
		return w, err
	}
	if !cfg.Enabled {
		if _, err = tx.Exec(ctx, `DELETE FROM governance_project_inspections WHERE realm=$1 AND project_id=$2`, realm, project); err != nil {
			return w, err
		}
	}
	return w, tx.Commit(ctx)
}

// The project row lock serializes automatic and manual checks. Work and the
// next wakeup commit together; other replicas can claim different projects.
func (s *Store) InspectDueProject(ctx context.Context) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var realm, project string
	err = tx.QueryRow(ctx, `SELECT realm,project_id FROM governance_project_watch WHERE next_at<=now()
 ORDER BY next_at,realm,project_id LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&realm, &project)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	// A failed project must not starve other due projects or overwrite its last successful report.
	err = pgx.BeginFunc(ctx, tx, func(child pgx.Tx) error {
		var active bool
		if e := child.QueryRow(ctx, `SELECT EXISTS(SELECT FROM projects WHERE realm=$1 AND id=$2 AND status='active')`, realm, project).Scan(&active); e != nil {
			return e
		}
		if !active {
			_, e := child.Exec(ctx, `UPDATE governance_project_watch SET next_at=now()+interval '1 hour',changed_at=now() WHERE realm=$1 AND project_id=$2`, realm, project)
			return e
		}
		return inspectProject(ctx, child, realm, project, 0)
	})
	if err != nil {
		if _, e := tx.Exec(ctx, `UPDATE governance_project_watch SET failed_at=clock_timestamp(),next_at=clock_timestamp()+interval '1 minute' WHERE realm=$1 AND project_id=$2`, realm, project); e != nil {
			return false, e
		}
	}
	if e := tx.Commit(ctx); e != nil {
		return false, e
	}
	return true, err
}

func (s *Store) InspectProject(ctx context.Context, realm, project, user string, expected int) error {
	if expected < 1 {
		return ErrBadRequest
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		role, err := planRole(ctx, tx, realm, project, user, true)
		if err != nil {
			return err
		}
		if role != "owner" {
			return ErrForbidden
		}
		return inspectProject(ctx, tx, realm, project, expected)
	})
}

type inspectionUpdate struct {
	Fact    domain.InspectionFact `json:"fact"`
	Source  json.RawMessage       `json:"source"`
	Revisit *time.Time            `json:"revisit"`
}

func inspectProject(ctx context.Context, tx pgx.Tx, realm, project string, expected int) error {
	var w ProjectWatch
	err := w.scan(tx.QueryRow(ctx, `SELECT `+watchColumns+` FROM governance_project_watch WHERE realm=$1 AND project_id=$2 FOR UPDATE`, realm, project))
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrConflict
	}
	if err != nil {
		return err
	}
	if !w.Settings.Enabled || !w.Settings.Valid() || expected != 0 && expected != w.Settings.Revision {
		return ErrConflict
	}
	var now time.Time
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return err
	}
	last := w.changed
	if w.Checked != nil && w.Checked.After(last) {
		last = *w.Checked
	}
	next, slots := w.Settings.Schedule(last, now)
	// Resolve expensive JSON and checkpoint data only for changed or due rows.
	rows, err := tx.Query(ctx, `WITH delta AS MATERIALIZED (
  SELECT t.id,t.state,t.business_state,t.updated_at,h.run_id,h.revision,b.plan_id,b.node_id,i.fact,v.source
  FROM governance_project_plans p JOIN governance_plan_bindings b ON b.plan_id=p.id
  JOIN governance_delegation_tasks t ON t.id=b.task_id AND t.realm=p.realm AND t.project_id=p.project_id
  JOIN governance_progress_heads h ON h.realm=t.realm AND h.task_id=t.id
  LEFT JOIN governance_project_inspections i ON i.realm=p.realm AND i.project_id=p.project_id AND i.task_id=t.id
  CROSS JOIN LATERAL (SELECT jsonb_build_array($3::bigint,p.rev,h.run_id,h.revision,t.state,t.business_state,extract(epoch from t.updated_at)) AS source) v
  WHERE p.realm=$1 AND p.project_id=$2 AND (i.source IS DISTINCT FROM v.source OR i.revisit_at<=$4)
 ) SELECT d.id,d.state,coalesce(d.business_state,''),d.updated_at,d.run_id,r.created_at,
  coalesce(u.payload->>'status',''),u.created_at,(u.payload->>'due_at')::timestamptz,
  coalesce(n.item->>'due',''),coalesce((p.spec->>'reminder_hours')::int,0),d.fact,d.source
 FROM delta d JOIN governance_project_plans p ON p.id=d.plan_id
 JOIN governance_task_runs r ON r.id=d.run_id AND r.task_id=d.id AND r.realm=$1
 LEFT JOIN governance_task_progress u ON u.realm=$1 AND u.task_id=d.id AND u.run_id=d.run_id AND u.revision=d.revision
 LEFT JOIN LATERAL jsonb_array_elements(p.spec->'nodes') n(item) ON n.item->>'id'=d.node_id`, realm, project, w.Settings.Revision, now)
	if err != nil {
		return err
	}
	var changes []inspectionUpdate
	for rows.Next() {
		var item domain.WorkforceProgressItem
		var run domain.TaskRun
		var cp domain.TaskProgress
		var checkpoint *time.Time
		var prior *domain.InspectionFact
		var source json.RawMessage
		task := &item.Task
		if err = rows.Scan(&task.ID, &task.State, &task.BusinessState, &task.UpdatedAt, &run.ID, &run.CreatedAt, &cp.Status, &checkpoint, &cp.DueAt, &item.Commitment, &item.ReminderHours, &prior, &source); err != nil {
			rows.Close()
			return err
		}
		item.Run = &run
		if checkpoint != nil {
			cp.RunID, cp.UpdatedAt = run.ID, *checkpoint
			item.Progress = &cp
		}
		item.Health = domain.ProgressHealth(*task, &run, item.Progress, now)
		item.ApplyPlanHealth(now)
		var old domain.InspectionFact
		if prior != nil {
			old = *prior
		}
		fact := domain.InspectTask(item, old, now, w.Settings.EscalateHours)
		changes = append(changes, inspectionUpdate{fact, source, domain.RevisitInspection(item, fact, now, w.Settings.EscalateHours)})
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	if len(changes) > 0 {
		_, err = tx.Exec(ctx, `INSERT INTO governance_project_inspections(realm,project_id,task_id,fact,source,revisit_at)
   SELECT $1,$2,x->'fact'->>'task',x->'fact',x->'source',(x->>'revisit')::timestamptz FROM jsonb_array_elements($3::jsonb) x
   ON CONFLICT(realm,project_id,task_id) DO UPDATE SET fact=excluded.fact,source=excluded.source,revisit_at=excluded.revisit_at`, realm, project, changes)
		if err != nil {
			return err
		}
	}
	for _, slot := range slots {
		tag, err := tx.Exec(ctx, `INSERT INTO governance_project_reports(realm,project_id,kind,period,generated_at,facts)
   SELECT $1,$2,$3,$4::date,$5,coalesce(jsonb_agg(fact),'[]'::jsonb) FROM governance_project_inspections
   WHERE realm=$1 AND project_id=$2 ON CONFLICT DO NOTHING`, realm, project, slot.Kind, slot.At, now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 1 {
			if err = notifyReport(ctx, tx, realm, project, slot, w.Settings.Notify); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `DELETE FROM governance_project_reports WHERE realm=$1 AND project_id=$2 AND kind=$3 AND period IN
   (SELECT period FROM governance_project_reports WHERE realm=$1 AND project_id=$2 AND kind=$3 ORDER BY period DESC OFFSET 8)`, realm, project, slot.Kind)
		if err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `UPDATE governance_project_watch SET checked_at=$3,next_at=least($4::timestamptz,
  (SELECT min(revisit_at) FROM governance_project_inspections WHERE realm=$1 AND project_id=$2)),failed_at=NULL WHERE realm=$1 AND project_id=$2`, realm, project, now, next)
	return err
}
