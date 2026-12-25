package gateway

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

var ErrFlowConsumed = errors.New("scheduled answer already admitted, expired or changed")

// This queue stores no model input, credentials or callable target. A live
// authoritative flow worker must re-check the run and submit a fresh signed
// admission each time. An abandoned waiter can never be started by a sweep.
const flowCapacityDDL = `
CREATE TABLE IF NOT EXISTS llm_flow_capacity (
 operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, realm TEXT NOT NULL,
 account_key TEXT NOT NULL, queued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 eligible_until TIMESTAMPTZ NOT NULL, request_id TEXT, admitted_at TIMESTAMPTZ
);
ALTER TABLE llm_flow_capacity ADD COLUMN IF NOT EXISTS wait_receipt TEXT;
CREATE INDEX IF NOT EXISTS llm_flow_capacity_pending ON llm_flow_capacity(account_key,eligible_until,queued_at)
 WHERE request_id IS NULL;
CREATE TABLE IF NOT EXISTS llm_flow_capacity_turns (
 account_key TEXT NOT NULL,realm TEXT NOT NULL,last_served TIMESTAMPTZ NOT NULL,
 PRIMARY KEY(account_key,realm)
);
`

type FlowWake struct {
	Operation, Fingerprint, Realm string
	Receipt                       string
	Expires                       int64
}

type FlowWait struct {
	RetryAfter time.Duration
	Reason     string
	Receipt    string
}

func (w *FlowWait) Error() string { return "scheduled answer waiting for provider capacity" }

// Called after recovering crashed owners under the account lock. A durable
// operation is bound to its original input, identity and actual provider key.
// Exactly one independent system answer can drain per account at a time.
func takeFlowTurn(ctx context.Context, tx pgx.Tx, key, ticket string, job FlowWake) error {
	var remaining float64
	if err := tx.QueryRow(ctx, `SELECT CASE WHEN retry_at>clock_timestamp()
 THEN extract(epoch FROM retry_at-clock_timestamp())::float8 ELSE 0 END
 FROM llm_provider_usage WHERE account_key=$1`, key).Scan(&remaining); err != nil {
		return err
	}

	// Liveness is only used for fairness among waiting, never dispatched, jobs.
	// Every attempt requires a freshly signed, authorized caller.
	var valid bool
	// Each 425 transfers a one-use random receipt. Missing queue state must
	// reject recovery, including after a backup restore or an old deployment.
	var err error
	if job.Receipt == "" {
		err = tx.QueryRow(ctx, `INSERT INTO llm_flow_capacity(operation,fingerprint,realm,account_key,eligible_until,wait_receipt)
 VALUES($1,$2,$3,$4,clock_timestamp()+interval '4 seconds',$6)
 ON CONFLICT(operation) DO NOTHING RETURNING to_timestamp($5)>clock_timestamp()`, job.Operation, job.Fingerprint, job.Realm, key, job.Expires, ticket).Scan(&valid)
	} else {
		err = tx.QueryRow(ctx, `UPDATE llm_flow_capacity SET eligible_until=clock_timestamp()+interval '4 seconds',wait_receipt=$6
 WHERE operation=$1 AND fingerprint=$2 AND realm=$3 AND account_key=$4 AND wait_receipt=$7
 AND request_id IS NULL AND queued_at>clock_timestamp()-interval '5 minutes'
 RETURNING to_timestamp($5)>clock_timestamp()`, job.Operation, job.Fingerprint, job.Realm, key, job.Expires, ticket, job.Receipt).Scan(&valid)
	}
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !valid) {
		return ErrFlowConsumed
	}
	if err != nil {
		return err
	}
	if remaining > 0 {
		return &FlowWait{RetryAfter: time.Duration(remaining * float64(time.Second)), Reason: "cooldown", Receipt: ticket}
	}
	// Original requests (including retries) get priority. Only the opted-in
	// wake path waits for a quiet account. Ordinary traffic is unchanged.
	var active bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM llm_provider_requests WHERE account_key=$1)`, key).Scan(&active); err != nil {
		return err
	}
	if active {
		return &FlowWait{RetryAfter: time.Second, Reason: "in_flight", Receipt: ticket}
	}
	var next string
	err = tx.QueryRow(ctx, `SELECT q.operation FROM llm_flow_capacity q
 LEFT JOIN llm_flow_capacity_turns t ON t.account_key=q.account_key AND t.realm=q.realm
 WHERE q.account_key=$1 AND q.request_id IS NULL AND q.eligible_until>clock_timestamp()
 AND q.queued_at>clock_timestamp()-interval '5 minutes'
 ORDER BY t.last_served NULLS FIRST,q.queued_at,q.operation LIMIT 1`, key).Scan(&next)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && next != job.Operation) {
		return &FlowWait{RetryAfter: time.Second, Reason: "turn", Receipt: ticket}
	}
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `UPDATE llm_flow_capacity SET request_id=$2,wait_receipt=NULL,admitted_at=clock_timestamp() WHERE operation=$1`, job.Operation, ticket); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO llm_flow_capacity_turns(account_key,realm,last_served)
 VALUES($1,$2,clock_timestamp()) ON CONFLICT(account_key,realm) DO UPDATE SET last_served=excluded.last_served`, key, job.Realm)
	return err
}

func (g *Gateway) AdmitFlow(ctx context.Context, up Upstream, job FlowWake) (ProviderAdmission, error) {
	store, ok := g.sharedUsage.(*PgProviderUsage)
	if !ok || job.Operation == "" || job.Fingerprint == "" || job.Realm == "" {
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	return store.admit(ctx, providerKey(up), &job)
}

// Budget reservation and batching can outlive the authority or the replica's
// owner lock. Fail closed before committing the dispatch intent in either case.
func (g *Gateway) ConfirmFlow(ctx context.Context, ticket ProviderAdmission, job FlowWake) bool {
	s, ok := g.sharedUsage.(*PgProviderUsage)
	if !ok {
		return false
	}
	owner, err := s.ensureOwner(ctx)
	if err != nil || owner != ticket.owner {
		return false
	}
	var valid bool
	err = s.pool.QueryRow(ctx, `SELECT u.retry_at<=clock_timestamp() AND to_timestamp($7)>clock_timestamp()
 AND q.queued_at>clock_timestamp()-interval '5 minutes'
 FROM llm_provider_usage u JOIN llm_provider_requests r ON r.account_key=u.account_key
 JOIN llm_flow_capacity q ON q.account_key=u.account_key AND q.request_id=r.request_id
 WHERE u.account_key=$1 AND r.request_id=$2 AND r.owner_lock=$3
 AND q.operation=$4 AND q.fingerprint=$5 AND q.realm=$6 FOR UPDATE OF u`,
		providerDigest(ticket.key), ticket.id, owner, job.Operation, job.Fingerprint, job.Realm, job.Expires).Scan(&valid)
	return err == nil && valid
}

// A rejected budget or aborted batch can never become an executable job.
// Keep the operation tombstone, release only the unspent provider slot.
func (g *Gateway) AbortFlow(ctx context.Context, ticket ProviderAdmission) {
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if err := g.sharedUsage.Finish(persist, ticket, 499, "", nil); err != nil {
		g.onWarn("scheduled answer capacity cleanup requires reconciliation")
	}
}
