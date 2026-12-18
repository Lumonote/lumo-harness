package store

import (
	"context"
	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

// PortfolioSnapshot bounds the working set, keeps all selected projects in the
// same snapshot and applies the same membership and task scopes as ProjectPlans.
// Larger directories fall back to the existing paginated reader.
func (s *Store) PortfolioSnapshot(ctx context.Context, realm, user string, projects []string, admin bool) ([]*domain.ProjectPlan, bool, error) {
	if len(projects) == 0 || len(projects) > 12 {
		return nil, false, ErrBadRequest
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
 WHERE realm=$1 AND project_id=ANY($2) ORDER BY project_id,id LIMIT 49`, realm, projects)
	if err != nil {
		return nil, false, err
	}
	plans, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*domain.ProjectPlan, error) { p, e := readPlan(row); return &p, e })
	if err != nil {
		return nil, false, err
	}
	if len(plans) > 48 {
		return nil, true, nil
	}
	if err = planBindings(ctx, tx, plans, true); err != nil {
		return nil, false, err
	}
	if !admin {
		if err = restrictPlanBindings(ctx, tx, realm, user, plans); err != nil {
			return nil, false, err
		}
	}
	return plans, false, tx.Commit(ctx)
}
