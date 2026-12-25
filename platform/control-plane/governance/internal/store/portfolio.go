package store

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

// PortfolioBoundary contains the last plan returned in database sort order.
// A cursor never substitutes for membership or per-task authorization.
type PortfolioBoundary struct {
	Project string `json:"project"`
	Plan    string `json:"plan"`
}

const PortfolioPageSize = 48

// PortfolioSnapshot bounds the working set, keeps all selected projects in the
// same snapshot and applies the same membership and task scopes as ProjectPlans.
// Only the first 48 plans are hydrated. Each continuation repeats all access checks.
func (s *Store) PortfolioSnapshot(ctx context.Context, realm, user string, projects []string, admin bool, boundary ...PortfolioBoundary) ([]*domain.ProjectPlan, bool, error) {
	if len(projects) == 0 || len(projects) > 12 || len(boundary) > 1 {
		return nil, false, ErrBadRequest
	}
	var after PortfolioBoundary
	if len(boundary) == 1 {
		after = boundary[0]
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `SELECT p.id FROM projects p JOIN project_members m ON m.project_id=p.id
 JOIN governance_users u ON u.id=m.user_id AND u.realm=p.realm
 WHERE p.realm=$1 AND p.id=ANY($2) AND p.status='active' AND m.user_id=$3 AND u.status='active'
 ORDER BY p.id FOR SHARE OF p,m,u`, realm, projects, user)
	if err != nil {
		return nil, false, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, false, err
	}
	if len(ids) != len(projects) {
		return nil, false, ErrForbidden
	}
	if err = requireCurrentArtifactRole(ctx, tx, realm, user); err != nil {
		return nil, false, err
	}
	rows, err = tx.Query(ctx, `SELECT `+planColumns+` FROM governance_project_plans p
 WHERE realm=$1 AND project_id=ANY($2) AND (project_id,id)>($3::text,$4::text)
 ORDER BY project_id,id LIMIT $5`, realm, projects, after.Project, after.Plan, PortfolioPageSize+1)
	if err != nil {
		return nil, false, err
	}
	plans, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*domain.ProjectPlan, error) { p, e := readPlan(row); return &p, e })
	if err != nil {
		return nil, false, err
	}
	more := len(plans) > PortfolioPageSize
	if more && len(boundary) == 0 {
		return nil, true, nil
	}
	if more {
		plans = plans[:PortfolioPageSize]
	}
	if err = planBindings(ctx, tx, plans, true); err != nil {
		return nil, false, err
	}
	if !admin {
		if err = restrictPlanBindings(ctx, tx, realm, user, plans); err != nil {
			return nil, false, err
		}
	}
	return plans, more, tx.Commit(ctx)
}
