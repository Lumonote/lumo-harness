package store

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/flows/internal/domain"
)

const draftSourcesDDL = `CREATE TABLE IF NOT EXISTS flow_draft_sources (
 flow_id TEXT PRIMARY KEY REFERENCES flows(id) ON DELETE CASCADE,
 source JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`

// Generation can take time. Recheck current authority under locks after the
// model returns so a revoked user cannot persist a new draft.
func (s *Store) CreateSourcedDraft(ctx context.Context, id, project, realm, name, user string, definition, source json.RawMessage) (*domain.Flow, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var role string
	err = tx.QueryRow(ctx, `SELECT m.role FROM projects p JOIN project_members m ON m.project_id=p.id WHERE p.id=$1 AND p.realm=$2 AND p.status='active' AND m.user_id=$3 AND m.role IN ('owner','editor') FOR SHARE OF p,m`, project, realm, user).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrManagementForbidden
	}
	if err != nil {
		return nil, err
	}
	f, err := scanFlow(tx.QueryRow(ctx, `INSERT INTO flows(id,project_id,realm,name,author,definition) VALUES($1,$2,$3,$4,$5,$6) RETURNING `+flowCols, id, project, realm, name, user, definition))
	if isUniqueViolation(err) {
		return nil, ErrNameTaken
	}
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO flow_draft_sources(flow_id,source) VALUES($1,$2)`, id, source)
	if err != nil {
		return nil, err
	}
	return f, tx.Commit(ctx)
}
