package store

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/collaborator/internal/domain"
)

// Renewal is initiated by the trusted coordinator after validating its live
// parent, authorization and budget. The old grant has been retired in the
// metering store. Collaborator only moves the pointer to the replacement.
type CommandRenewal struct {
	Previous  string    `json:"previous_delegation"`
	Grant     string    `json:"metering_delegation"`
	Session   string    `json:"meter_session_ref"`
	ExpiresAt time.Time `json:"authorization_expires_at"`
}

var sessionNonce = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// Read only the command scoped to the authorized task. This never performs
// the implicit projection or expiry work of GetThreadCommand.
func (s *Store) CommandAwaitingAuthorization(ctx context.Context, realm, id, owner, project, task string) (ThreadCommand, error) {
	if validateRoundRef("project_id", project) != nil || validateRoundRef("task_id", task) != nil {
		return ThreadCommand{}, domain.ErrInvalidThread
	}
	c, err := scanCommand(s.pg.QueryRow(ctx, `SELECT `+commandColumns+` FROM thread_commands c
 WHERE realm=$1 AND id=$2 AND owner_user_id=$3 AND task_id=$5
 AND state IN ('waiting','pending') AND (authorization_blocked OR authorization_expires_at<=clock_timestamp())
 AND (state='pending' OR wake_deadline>clock_timestamp())
 AND EXISTS(SELECT 1 FROM threads t WHERE t.realm=c.realm AND t.id=c.thread_id AND t.project_id=$4
    AND t.task_id=c.task_id AND t.coordinator_session_ref=c.coordinator_session_ref AND t.node_id=c.node_id
    AND ((t.state='idle' AND c.state='pending') OR (t.state='awaiting' AND c.state='waiting')))
 AND NOT EXISTS(SELECT 1 FROM thread_rounds r WHERE r.realm=c.realm AND r.thread_id=c.thread_id AND r.attempt>=c.attempt)`,
		realm, id, owner, project, task))
	if errors.Is(err, pgx.ErrNoRows) {
		return ThreadCommand{}, ErrThreadRoundNotFound
	}
	return c, err
}

func ensureNotAdmitted(ctx context.Context, tx pgx.Tx, c ThreadCommand) error {
	var admitted bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM thread_rounds WHERE realm=$1 AND thread_id=$2 AND attempt>=$3)`, c.Realm, c.ThreadID, c.Attempt).Scan(&admitted); err != nil {
		return err
	}
	if admitted {
		return ErrThreadRoundConflict
	}
	return nil
}

// HoldThreadCommand is only for the claimant's explicit pre-start rejection
// of a metering grant. Losing the host or the claim token is NOT a rejection.
// A held command cannot be claimed without a separate, authorized renewal.
func (s *Store) HoldThreadCommand(ctx context.Context, realm, id, owner, node, token string) (ThreadCommand, error) {
	tx, err := s.pg.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return ThreadCommand{}, err
	}
	defer tx.Rollback(ctx)
	c, t, err := lockCommand(ctx, tx, realm, id, owner, "")
	if err != nil {
		return ThreadCommand{}, err
	}
	if t.State != domain.ThreadStateIdle || c.State != "claimed" || c.MeteringDelegation == "" {
		return ThreadCommand{}, ErrThreadRoundConflict
	}
	if err = checkClaim(ctx, tx, c, node, token); err != nil {
		return ThreadCommand{}, err
	}
	if err = ensureNotAdmitted(ctx, tx, c); err != nil {
		return ThreadCommand{}, err
	}
	// A rejection closes our local authorization window immediately. Legacy
	// commands may have no expiry, so record the hold time in that case.
	c, err = scanCommand(tx.QueryRow(ctx, `UPDATE thread_commands SET state='pending',claim_hash='',authorization_blocked=true,
 authorization_expires_at=least(authorization_expires_at,clock_timestamp())
 WHERE realm=$1 AND id=$2 RETURNING `+commandColumns, realm, id))
	if err != nil {
		return ThreadCommand{}, err
	}
	if err = logCommand(ctx, tx, c, "authorization_blocked", "claimed", ""); err != nil {
		return ThreadCommand{}, err
	}
	return c, tx.Commit(ctx)
}

func (s *Store) ReauthorizeThreadCommand(ctx context.Context, realm, id, owner string, req CommandRenewal) (ThreadCommand, error) {
	nonce, ok := strings.CutPrefix(req.Session, "thread-authority-"+id+"-")
	if !ok || !sessionNonce.MatchString(nonce) || len(req.Session) > 200 ||
		req.Grant == req.Previous || len(req.Grant) > 128 || len(req.Previous) > 128 || validateRoundRef("grant", req.Grant) != nil ||
		validateRoundRef("previous", req.Previous) != nil || req.ExpiresAt.IsZero() {
		return ThreadCommand{}, domain.ErrInvalidThread
	}
	tx, err := s.pg.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return ThreadCommand{}, err
	}
	defer tx.Rollback(ctx)
	c, t, err := lockCommand(ctx, tx, realm, id, owner, "")
	if err != nil {
		return ThreadCommand{}, err
	}
	if c.AuthorizationRevision > 0 && c.MeteringDelegation == req.Grant && c.MeterSessionRef == req.Session && c.AuthorizationExpiresAt != nil &&
		c.AuthorizationExpiresAt.Equal(req.ExpiresAt.Truncate(time.Microsecond)) {
		return c, tx.Commit(ctx)
	}
	if c.MeteringDelegation != req.Previous || c.MeterSessionRef == req.Session || c.WaitingReason != "waiting_authorization" ||
		!((t.State == domain.ThreadStateAwaiting && c.State == "waiting") || (t.State == domain.ThreadStateIdle && c.State == "pending")) {
		return ThreadCommand{}, ErrThreadRoundConflict
	}
	if err = ensureNotAdmitted(ctx, tx, c); err != nil {
		return ThreadCommand{}, err
	}
	c, err = scanCommand(tx.QueryRow(ctx, `UPDATE thread_commands SET metering_delegation=$3,meter_session_ref=$4,
 authorization_expires_at=$5,authorization_blocked=false,authorization_revision=authorization_revision+1
 WHERE realm=$1 AND id=$2 AND $5::timestamptz>clock_timestamp() AND $5::timestamptz<=clock_timestamp()+interval '11 minutes'
 AND (state='pending' OR wake_deadline>clock_timestamp()) RETURNING `+commandColumns, realm, id, req.Grant, req.Session, req.ExpiresAt))
	if errors.Is(err, pgx.ErrNoRows) {
		return ThreadCommand{}, ErrThreadRoundConflict
	}
	if err != nil {
		return ThreadCommand{}, err
	}
	if err = logCommand(ctx, tx, c, "reauthorized", c.State, ""); err != nil {
		return ThreadCommand{}, err
	}
	return c, tx.Commit(ctx)
}
