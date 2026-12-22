package store

import (
	"context"
	"errors"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/collaborator/internal/domain"
)

// Hold the Thread before the command, as in wake, admission and node loss.
// The per-Thread lock also serializes the "no round yet" test with admission.
func lockCommand(ctx context.Context, tx pgx.Tx, realm, id, owner, project string) (ThreadCommand, domain.Thread, error) {
	var c ThreadCommand
	thread, err := scanThread(tx.QueryRow(ctx, `SELECT `+threadColumns+` FROM threads
 WHERE realm=$1 AND id=(SELECT thread_id FROM thread_commands WHERE realm=$1 AND id=$2 AND owner_user_id=$3)
 AND ($4='' OR project_id=$4) FOR UPDATE`, realm, id, owner, project))
	if errors.Is(err, pgx.ErrNoRows) {
		return c, thread, ErrThreadRoundNotFound
	}
	if err != nil {
		return c, thread, err
	}
	c, err = scanCommand(tx.QueryRow(ctx, `SELECT `+commandColumns+` FROM thread_commands WHERE realm=$1 AND id=$2 AND owner_user_id=$3 FOR UPDATE`, realm, id, owner))
	if err != nil {
		return c, thread, err
	}
	if c.ThreadID != thread.ID || c.NodeID != thread.NodeID || c.TaskID != thread.TaskID || c.CoordinatorSessionRef != thread.CoordinatorSessionRef {
		return c, thread, ErrThreadRoundConflict
	}
	return c, thread, nil
}

func checkClaim(ctx context.Context, tx pgx.Tx, c ThreadCommand, node, token string) error {
	if node != c.NodeID || !threadRoundHash.MatchString(token) {
		return ErrThreadRoundConflict
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT claim_hash=$3 FROM thread_commands WHERE realm=$1 AND id=$2`, c.Realm, c.ID, commandTokenHash(token)).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return ErrThreadRoundConflict
	}
	return nil
}

func logCommand(ctx context.Context, tx pgx.Tx, c ThreadCommand, event, prior, round string) error {
	// No command prompts, session references, grant material or result text.
	_, err := tx.Exec(ctx, `INSERT INTO thread_command_audit
 (realm,command_id,actor,event,previous_state,command_state,round_state,authorization_revision)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, c.Realm, c.ID, c.OwnerUserID, event, prior, c.State, round, c.AuthorizationRevision)
	return err
}

type commandFinish struct{ node, token, state, summary string }

func (s *Store) FinishThreadCommand(ctx context.Context, realm, id, node, owner, token, state, runID, summary string) (ThreadCommand, error) {
	if (state != "completed" && state != "failed") || !threadRoundHash.MatchString(token) || !validRoundText(summary) || utf8.RuneCountInString(summary) > 16000 {
		return ThreadCommand{}, domain.ErrInvalidThread
	}
	if runID != id {
		return ThreadCommand{}, ErrThreadRoundConflict
	}
	return s.reconcileThreadCommand(ctx, realm, id, owner, "", "", &commandFinish{node, token, state, summary})
}

// ReconcileThreadCommand can only project a receipt. It never issues a claim,
// clears an uncertain command, restarts a runner or rewrites a past terminal.
func (s *Store) ReconcileThreadCommand(ctx context.Context, realm, id, owner, project, task string) (ThreadCommand, error) {
	if err := validateRoundRef("project_id", project); err != nil {
		return ThreadCommand{}, err
	}
	if err := validateRoundRef("task_id", task); err != nil {
		return ThreadCommand{}, err
	}
	return s.reconcileThreadCommand(ctx, realm, id, owner, project, task, nil)
}

func (s *Store) reconcileThreadCommand(ctx context.Context, realm, id, owner, project, task string, sent *commandFinish) (ThreadCommand, error) {
	tx, err := s.pg.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return ThreadCommand{}, err
	}
	defer tx.Rollback(ctx)
	c, _, err := lockCommand(ctx, tx, realm, id, owner, project)
	if err != nil {
		return ThreadCommand{}, err
	}
	if task != "" && c.TaskID != task {
		return ThreadCommand{}, ErrThreadRoundNotFound
	}
	if sent != nil {
		if err = checkClaim(ctx, tx, c, sent.node, sent.token); err != nil {
			return ThreadCommand{}, err
		}
	}
	if sent == nil && c.State != "claimed" {
		return c, tx.Commit(ctx)
	}
	r, err := scanThreadRound(tx.QueryRow(ctx, `SELECT `+threadRoundColumns+` FROM thread_rounds
 WHERE realm=$1 AND thread_id=$2 AND attempt=$3 AND task_id=$4 AND node_id=$5
 AND owner_user_id=$6 AND coordinator_session_ref=$7 AND run_id=$8`, realm, c.ThreadID, c.Attempt, c.TaskID, c.NodeID, owner, c.CoordinatorSessionRef, id))
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return ThreadCommand{}, err
	}
	if err != nil || r.CleanupPending || r.FinishedAt == nil ||
		(r.State != "completed" && r.State != "failed" && r.State != "cancelled") {
		if sent != nil {
			return ThreadCommand{}, ErrThreadRoundConflict
		}
		return c, tx.Commit(ctx)
	}
	// The durable, cleaned-up round is the only outcome authority. A network
	// failure while submitting completed can never be recast as an Agent failure.
	outcome := r.State
	if outcome == "cancelled" {
		outcome = "failed"
	}
	if c.State == "claimed" {
		c, err = scanCommand(tx.QueryRow(ctx, `UPDATE thread_commands SET state=$3,run_id=id,summary=$4,finished_at=clock_timestamp()
    WHERE realm=$1 AND id=$2 AND state='claimed' RETURNING `+commandColumns, realm, id, outcome, r.Summary))
		if err != nil {
			return ThreadCommand{}, err
		}
		if err = logCommand(ctx, tx, c, "projected", "claimed", r.State); err != nil {
			return ThreadCommand{}, err
		}
	}
	if sent != nil && (c.State != outcome || c.RunID != id || c.Summary != r.Summary || sent.state != outcome || sent.summary != r.Summary) {
		if err = logCommand(ctx, tx, c, "finish_conflict", c.State, r.State); err != nil {
			return ThreadCommand{}, err
		}
		if err = tx.Commit(ctx); err != nil {
			return ThreadCommand{}, err
		}
		return ThreadCommand{}, ErrThreadRoundConflict
	}
	return c, tx.Commit(ctx)
}
