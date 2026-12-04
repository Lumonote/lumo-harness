package store

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/collaborator/internal/domain"
)

// CheckpointThreadRound runs only after the Agent and its durable writer close.
// It retains the active slot until revocation succeeds; no replay grants a turn.
func (s *Store) CheckpointThreadRound(ctx context.Context, realm, threadID, runID, token, state, summary string) (ThreadRoundReceipt, error) {
	if (state != "completed" && state != "failed" && state != "cancelled") || !threadRoundHash.MatchString(token) || !validRoundText(summary) || utf8.RuneCountInString(summary) > 16000 {
		return ThreadRoundReceipt{}, domain.ErrInvalidThread
	}
	tx, err := s.pg.Begin(ctx)
	if err != nil {
		return ThreadRoundReceipt{}, err
	}
	defer tx.Rollback(ctx)
	// Preserve the same lock order as admission, finish and node-loss handling.
	if _, err = tx.Exec(ctx, `SELECT id FROM threads WHERE realm=$1 AND id=$2 FOR UPDATE`, realm, threadID); err != nil {
		return ThreadRoundReceipt{}, err
	}
	r, err := scanThreadRound(tx.QueryRow(ctx, `SELECT `+threadRoundColumns+` FROM thread_rounds WHERE realm=$1 AND thread_id=$2 AND run_id=$3 FOR UPDATE`, realm, threadID, runID))
	if err == pgx.ErrNoRows {
		return r, ErrThreadRoundNotFound
	}
	if err != nil {
		return r, err
	}
	var stored string
	if err = tx.QueryRow(ctx, `SELECT token_hash FROM thread_rounds WHERE realm=$1 AND thread_id=$2 AND run_id=$3`, realm, threadID, runID).Scan(&stored); err != nil {
		return r, err
	}
	digest := sha256.Sum256([]byte(token))
	if subtle.ConstantTimeCompare([]byte(stored), []byte(hex.EncodeToString(digest[:]))) != 1 {
		return r, ErrThreadRoundConflict
	}
	if r.OutcomeState != "" && (r.OutcomeState != state || r.OutcomeSummary != summary) {
		return r, fmt.Errorf("%w: checkpoint is immutable", ErrThreadRoundConflict)
	}
	if r.State != "running" {
		if r.State != state || r.Summary != summary {
			return r, ErrThreadRoundConflict
		}
		return r, tx.Commit(ctx)
	}
	r, err = scanThreadRound(tx.QueryRow(ctx, `UPDATE thread_rounds SET outcome_state=$4,outcome_summary=$5,cleanup_pending=true WHERE realm=$1 AND thread_id=$2 AND run_id=$3 RETURNING `+threadRoundColumns, realm, threadID, runID, state, summary))
	if err != nil {
		return r, err
	}
	return r, tx.Commit(ctx)
}

// Recovery is service-authenticated and binds the original request hash. The
// caller has revoked the saved Session scope; this cannot change the result.
func (s *Store) RecoverThreadRound(ctx context.Context, realm, threadID, runID, requestHash string) (ThreadRoundReceipt, error) {
	r, err := s.GetThreadRound(ctx, realm, threadID, runID)
	if err != nil {
		return r, err
	}
	if r.RequestHash != requestHash || r.OutcomeState == "" {
		return r, ErrThreadRoundConflict
	}
	return s.finishThreadRound(ctx, realm, threadID, runID, "", r.OutcomeState, r.OutcomeSummary, true)
}
