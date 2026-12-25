package store

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5"
)

// RenewApproval consumes a separately verified expired authorization receipt.
// The run and membership locks fence concurrent resume, revocation and renewals.
// Keeping the attempt preserves the original effect's idempotency key.
func (s *Store) RenewApproval(ctx context.Context, realm, user, flow string, id int64, node string, attempt int, approval string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var status string
	var ledgerVersion int
	err = tx.QueryRow(ctx, `SELECT r.status,r.ledger_version FROM flow_runs r JOIN flows f ON f.id=r.flow_id JOIN projects p ON p.id=f.project_id AND p.realm=f.realm JOIN project_members m ON m.project_id=p.id AND m.user_id=$2 AND m.role IN ('owner','editor') WHERE f.realm=$1 AND f.id=$3 AND r.id=$4 AND r.execution_user_id=$2 AND f.status IN ('published','targeted') AND p.status='active' FOR UPDATE OF r FOR SHARE OF f,p,m`, realm, user, flow, id).Scan(&status, &ledgerVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrManagementForbidden
	}
	if err != nil {
		return err
	}
	if ledgerVersion != durableLedgerVersion {
		return ErrUnsupportedRunLedger
	}
	if status != "waiting" && status != "failed" {
		return ErrResumeConflict
	}
	tag, err := tx.Exec(ctx, `UPDATE flow_manual_node_attempts SET status='ready',output=output-'approval'-'ask'-'recovery',error=NULL,finished_at=NULL WHERE run_id=$1 AND node_id=$2 AND attempt=$3 AND status='waiting' AND operator IN ('connector.invoke','tool.invoke','connector.compensate') AND output->'approval'->>'id'=$4 AND attempt=(SELECT max(attempt) FROM flow_manual_node_attempts WHERE run_id=$1 AND node_id=$2)`, id, node, attempt, approval)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrResumeConflict
	}
	_, err = tx.Exec(ctx, `INSERT INTO flow_approval_renewals(run_id,node_id,attempt,approval_id,actor) VALUES($1,$2,$3,$4,$5)`, id, node, attempt, approval, user)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
