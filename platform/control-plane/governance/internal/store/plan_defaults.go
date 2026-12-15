package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Defaults seed new drafts only; changing a project never rewrites a signed-off
// plan. A removed member is not suggested to newly opened editors.
func (s *Store) PlanDefaults(ctx context.Context, realm, project, user string, update *domain.PlanDefaults) (domain.PlanDefaults, error) {
	var d domain.PlanDefaults
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return d, err
	}
	defer tx.Rollback(ctx)
	role, err := planRole(ctx, tx, realm, project, user, update != nil)
	if err != nil {
		return d, err
	}
	if update == nil {
		err = tx.QueryRow(ctx, `SELECT rev,worker,reviewer,reminder_hours FROM governance_plan_defaults WHERE realm=$1 AND project_id=$2`, realm, project).Scan(&d.Revision, &d.Worker, &d.Reviewer, &d.ReminderHours)
		if errors.Is(err, pgx.ErrNoRows) {
			d.ReminderHours = 24
		} else if err != nil {
			return d, err
		}
	} else {
		if role != "owner" {
			return d, ErrForbidden
		}
		if !update.Valid() {
			return d, fmt.Errorf("%w: 请核对负责人、评审人和催办时限", ErrBadRequest)
		}
		d = *update
	}
	for _, id := range []*string{&d.Worker, &d.Reviewer} {
		if *id == "" {
			continue
		}
		var active bool
		err = tx.QueryRow(ctx, `SELECT true FROM project_members m JOIN governance_users u ON u.id=m.user_id AND u.realm=$1
 WHERE m.project_id=$2 AND m.user_id=$3 AND u.status='active' FOR SHARE OF m,u`, realm, project, *id).Scan(&active)
		if errors.Is(err, pgx.ErrNoRows) {
			if update != nil {
				return d, fmt.Errorf("%w: 仅可选择有效项目成员", ErrBadRequest)
			}
			*id = ""
		} else if err != nil {
			return d, err
		}
	}
	if update != nil {
		if d.Revision == 0 {
			err = tx.QueryRow(ctx, `INSERT INTO governance_plan_defaults(realm,project_id,worker,reviewer,reminder_hours,updated_by,rev)
 VALUES($1,$2,$3,$4,$5,$6,1) ON CONFLICT DO NOTHING RETURNING rev`, realm, project, d.Worker, d.Reviewer, d.ReminderHours, user).Scan(&d.Revision)
		} else {
			err = tx.QueryRow(ctx, `UPDATE governance_plan_defaults SET worker=$3,reviewer=$4,reminder_hours=$5,updated_by=$6,rev=rev+1,updated_at=now()
 WHERE realm=$1 AND project_id=$2 AND rev=$7 RETURNING rev`, realm, project, d.Worker, d.Reviewer, d.ReminderHours, user, d.Revision).Scan(&d.Revision)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return d, ErrConflict
		}
		if err != nil {
			return d, err
		}
	}
	return d, tx.Commit(ctx)
}
