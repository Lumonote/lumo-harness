package gateway

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/llm-gateway/internal/domain"
)

var ErrProviderStateUnavailable = errors.New("shared provider capacity state unavailable")

const providerUsageDDL = `CREATE TABLE IF NOT EXISTS llm_provider_usage (
 account_key TEXT PRIMARY KEY, requests BIGINT NOT NULL DEFAULT 0, failures BIGINT NOT NULL DEFAULT 0,
 input_tokens BIGINT NOT NULL DEFAULT 0, output_tokens BIGINT NOT NULL DEFAULT 0,
 consecutive_failures INTEGER NOT NULL DEFAULT 0, retry_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
 updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE llm_provider_usage ADD COLUMN IF NOT EXISTS uncertain_completions BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS llm_provider_requests (
 request_id TEXT PRIMARY KEY, account_key TEXT NOT NULL, owner_lock BIGINT NOT NULL,
 admitted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS llm_provider_request_account ON llm_provider_requests(account_key);
`

type ProviderAdmission struct {
	key   [32]byte
	id    string
	owner int64
}
type ProviderUsageStore interface {
	Admit(context.Context, [32]byte) (ProviderAdmission, error)
	Finish(context.Context, ProviderAdmission, int, string, *domain.Usage) error
	Read(context.Context, [32]byte) (ProviderUsage, error)
}

// Each replica keeps one dedicated PG session lock. Durable admission rows
// owned by a disconnected replica can be identified by any surviving replica.
// This uses one connection per process, never one per streaming request.
type PgProviderUsage struct {
	pool    *pgxpool.Pool
	mu      sync.Mutex
	owner   *pgx.Conn
	ownerID int64
	closed  bool
}

func NewPgProviderUsage(ctx context.Context, pool *pgxpool.Pool) (*PgProviderUsage, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(1668244582,1886547814)`); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, providerUsageDDL+flowCapacityDDL); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &PgProviderUsage{pool: pool}, nil
}
func (s *PgProviderUsage) Close() { s.mu.Lock(); defer s.mu.Unlock(); s.closed = true; s.closeOwner() }
func (s *PgProviderUsage) closeOwner() {
	if s.owner != nil {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = s.owner.Close(ctx)
		s.owner = nil
	}
}
func (s *PgProviderUsage) retireOwner(id int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ownerID == id {
		s.closeOwner()
	}
}
func (s *PgProviderUsage) ensureOwner(ctx context.Context) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, ErrProviderStateUnavailable
	}
	if s.owner != nil {
		if s.owner.Ping(ctx) == nil {
			return s.ownerID, nil
		}
		s.closeOwner()
	}
	var random [8]byte
	if _, err := rand.Read(random[:]); err != nil {
		return 0, ErrProviderStateUnavailable
	}
	id := int64(binary.BigEndian.Uint64(random[:]))
	conn, err := pgx.ConnectConfig(ctx, s.pool.Config().ConnConfig.Copy())
	if err != nil {
		return 0, ErrProviderStateUnavailable
	}
	var acquired bool
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, id).Scan(&acquired); err != nil || !acquired {
		_ = conn.Close(ctx)
		return 0, ErrProviderStateUnavailable
	}
	s.owner = conn
	s.ownerID = id
	return id, nil
}
func providerDigest(key [32]byte) string { return hex.EncodeToString(key[:]) }

// The account row lock serializes recovery and admission. Unknown completions
// conservatively consume a five-minute cooldown. Live requests already sent
// cannot be withdrawn; old receipts cannot later clear this recovery cooldown.
func recoverProviderRequests(ctx context.Context, tx pgx.Tx, key string) error {
	rows, err := tx.Query(ctx, `SELECT request_id,owner_lock,admitted_at<clock_timestamp()-interval '15 minutes' FROM llm_provider_requests WHERE account_key=$1`, key)
	if err != nil {
		return err
	}
	type pending struct {
		id      string
		owner   int64
		expired bool
	}
	var requests []pending
	for rows.Next() {
		var p pending
		if err := rows.Scan(&p.id, &p.owner, &p.expired); err != nil {
			rows.Close()
			return err
		}
		requests = append(requests, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	dead := map[int64]bool{}
	checked := map[int64]bool{}
	lost := []string{}
	for _, p := range requests {
		if !checked[p.owner] {
			var unlocked bool
			if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock($1)`, p.owner).Scan(&unlocked); err != nil {
				return err
			}
			checked[p.owner] = true
			dead[p.owner] = unlocked
		}
		if p.expired || dead[p.owner] {
			lost = append(lost, p.id)
		}
	}
	if len(lost) == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx, `DELETE FROM llm_provider_requests WHERE request_id=ANY($1)`, lost); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE llm_provider_usage SET failures=failures+$2,uncertain_completions=uncertain_completions+$2,
 consecutive_failures=LEAST(32,consecutive_failures+1),retry_at=GREATEST(retry_at,clock_timestamp()+interval '5 minutes'),updated_at=clock_timestamp() WHERE account_key=$1`, key, len(lost))
	return err
}
func (s *PgProviderUsage) Admit(ctx context.Context, key [32]byte) (ProviderAdmission, error) {
	return s.admit(ctx, key, nil)
}

func (s *PgProviderUsage) admit(ctx context.Context, key [32]byte, job *FlowWake) (ProviderAdmission, error) {
	owner, err := s.ensureOwner(ctx)
	if err != nil {
		return ProviderAdmission{}, err
	}
	ticket := ProviderAdmission{key: key, owner: owner}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	ticket.id = hex.EncodeToString(random[:])
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	defer tx.Rollback(ctx)
	digest := providerDigest(key)
	if _, err := tx.Exec(ctx, `INSERT INTO llm_provider_usage(account_key) VALUES($1) ON CONFLICT DO NOTHING`, digest); err != nil {
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	if _, err := tx.Exec(ctx, `SELECT account_key FROM llm_provider_usage WHERE account_key=$1 FOR UPDATE`, digest); err != nil {
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	if err := recoverProviderRequests(ctx, tx, digest); err != nil {
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	if job != nil {
		if err := takeFlowTurn(ctx, tx, digest, ticket.id, *job); err != nil {
			var wait *FlowWait
			if errors.Is(err, ErrFlowConsumed) {
				return ProviderAdmission{}, err
			}
			if errors.As(err, &wait) && tx.Commit(ctx) == nil {
				return ProviderAdmission{}, wait
			}
			return ProviderAdmission{}, ErrProviderStateUnavailable
		}
	}
	tag, err := tx.Exec(ctx, `UPDATE llm_provider_usage SET requests=requests+1,updated_at=clock_timestamp() WHERE account_key=$1 AND retry_at<=clock_timestamp()`, digest)
	if err != nil {
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	if tag.RowsAffected() != 1 {
		if tx.Commit(ctx) != nil {
			return ProviderAdmission{}, ErrProviderStateUnavailable
		}
		return ProviderAdmission{}, ErrProviderBackoff
	}
	if _, err := tx.Exec(ctx, `INSERT INTO llm_provider_requests(request_id,account_key,owner_lock) VALUES($1,$2,$3)`, ticket.id, digest, owner); err != nil {
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	if tx.Commit(ctx) != nil {
		s.retireOwner(owner)
		return ProviderAdmission{}, ErrProviderStateUnavailable
	}
	return ticket, nil
}
func (s *PgProviderUsage) Finish(ctx context.Context, ticket ProviderAdmission, status int, retry string, usage *domain.Usage) (err error) {
	defer func() {
		if err != nil {
			s.retireOwner(ticket.owner)
		}
	}()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ErrProviderStateUnavailable
	}
	defer tx.Rollback(ctx)
	var state ProviderUsage
	var now time.Time
	digest := providerDigest(ticket.key)
	err = tx.QueryRow(ctx, `SELECT requests,failures,input_tokens,output_tokens,consecutive_failures,
 CASE WHEN isfinite(retry_at) THEN retry_at ELSE 'epoch'::timestamptz END,clock_timestamp()
 FROM llm_provider_usage WHERE account_key=$1 FOR UPDATE`, digest).Scan(&state.Requests, &state.Failures, &state.InputTokens, &state.OutputTokens, &state.ConsecutiveFailures, &state.RetryAt, &now)
	if err != nil {
		return ErrProviderStateUnavailable
	}
	tag, err := tx.Exec(ctx, `DELETE FROM llm_provider_requests WHERE request_id=$1 AND account_key=$2 AND owner_lock=$3`, ticket.id, digest, ticket.owner)
	if err != nil {
		return ErrProviderStateUnavailable
	}
	// A duplicate completion or an admission recovered as uncertain cannot be
	// counted again or override the conservative recovery state.
	if tag.RowsAffected() == 0 {
		if tx.Commit(ctx) != nil {
			return ErrProviderStateUnavailable
		}
		return nil
	}
	state = finishProviderUsage(state, now, status, retry, usage)
	if _, err = tx.Exec(ctx, `UPDATE llm_provider_usage SET failures=$2,input_tokens=$3,output_tokens=$4,consecutive_failures=$5,retry_at=$6,updated_at=clock_timestamp() WHERE account_key=$1`, digest, state.Failures, state.InputTokens, state.OutputTokens, state.ConsecutiveFailures, state.RetryAt); err != nil {
		return ErrProviderStateUnavailable
	}
	if tx.Commit(ctx) != nil {
		return ErrProviderStateUnavailable
	}
	return nil
}
func (s *PgProviderUsage) Read(ctx context.Context, key [32]byte) (ProviderUsage, error) {
	var state ProviderUsage
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return state, ErrProviderStateUnavailable
	}
	defer tx.Rollback(ctx)
	digest := providerDigest(key)
	var present string
	err = tx.QueryRow(ctx, `SELECT account_key FROM llm_provider_usage WHERE account_key=$1 FOR UPDATE`, digest).Scan(&present)
	if errors.Is(err, pgx.ErrNoRows) {
		return state, nil
	}
	if err != nil {
		return state, ErrProviderStateUnavailable
	}
	if err := recoverProviderRequests(ctx, tx, digest); err != nil {
		return state, ErrProviderStateUnavailable
	}
	err = tx.QueryRow(ctx, `SELECT requests,failures,input_tokens,output_tokens,consecutive_failures,
 CASE WHEN isfinite(retry_at) THEN retry_at ELSE 'epoch'::timestamptz END,uncertain_completions,
 (SELECT count(*) FROM llm_provider_requests WHERE account_key=$1)
 FROM llm_provider_usage WHERE account_key=$1`, digest).Scan(&state.Requests, &state.Failures, &state.InputTokens, &state.OutputTokens, &state.ConsecutiveFailures, &state.RetryAt, &state.UncertainCompletions, &state.PendingRequests)
	if err != nil || tx.Commit(ctx) != nil {
		return ProviderUsage{}, ErrProviderStateUnavailable
	}
	if !state.RetryAt.After(time.Unix(0, 0)) {
		state.RetryAt = time.Time{}
	}
	return state, nil
}
func (g *Gateway) SetProviderUsageStore(store ProviderUsageStore) { g.sharedUsage = store }
func (g *Gateway) ProviderStatus(ctx context.Context, up Upstream) (ProviderUsage, error) {
	if g.sharedUsage != nil {
		return g.sharedUsage.Read(ctx, providerKey(up))
	}
	return g.Usage(up), nil
}
