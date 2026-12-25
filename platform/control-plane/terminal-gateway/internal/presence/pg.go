package presence

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const presenceDDL = `
CREATE TABLE IF NOT EXISTS terminal_presence (
 session_ref TEXT NOT NULL, terminal_id TEXT NOT NULL, generation TEXT NOT NULL,
 kind TEXT NOT NULL, renderers JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
 PRIMARY KEY (session_ref, terminal_id)
);
CREATE INDEX IF NOT EXISTS terminal_presence_expiry_idx ON terminal_presence (expires_at);
`

// The database clock is authoritative so replicas need not agree on wall time.
type PGStore struct {
	pool *pgxpool.Pool
	ttl  time.Duration
}

type pgLease struct {
	store                     *PGStore
	ref, terminal, generation string
}

func NewPG(ctx context.Context, pool *pgxpool.Pool, ttl time.Duration) (*PGStore, error) {
	if ttl <= 0 {
		ttl = 30 * time.Second
	}
	if _, err := pool.Exec(ctx, presenceDDL); err != nil {
		return nil, err
	}
	return &PGStore{pool: pool, ttl: max(ttl, 3*time.Millisecond)}, nil
}
func (s *PGStore) HeartbeatInterval() time.Duration { return s.ttl / 3 }

func (s *PGStore) Join(ctx context.Context, e Entry) (Lease, error) {
	l := &pgLease{store: s, ref: e.SessionRef, terminal: e.TerminalID, generation: rand.Text()}
	renderers, err := json.Marshal(e.Renderers)
	if err != nil {
		return nil, err
	}
	_, err = s.pool.Exec(ctx, `INSERT INTO terminal_presence(session_ref,terminal_id,generation,kind,renderers,expires_at)
 VALUES($1,$2,$3,$4,$5,clock_timestamp()+$6*interval '1 millisecond')
 ON CONFLICT(session_ref,terminal_id) DO UPDATE SET generation=EXCLUDED.generation,
 kind=EXCLUDED.kind,renderers=EXCLUDED.renderers,expires_at=clock_timestamp()+$6*interval '1 millisecond'`,
		l.ref, l.terminal, l.generation, e.Kind, renderers, s.ttl.Milliseconds())
	if err != nil {
		return nil, err
	}
	return l, nil
}
func (l *pgLease) Renew(ctx context.Context) (bool, error) {
	result, err := l.store.pool.Exec(ctx, `UPDATE terminal_presence SET expires_at=clock_timestamp()+$4*interval '1 millisecond'
 WHERE session_ref=$1 AND terminal_id=$2 AND generation=$3 AND expires_at>clock_timestamp()`, l.ref, l.terminal, l.generation, l.store.ttl.Milliseconds())
	return result.RowsAffected() == 1, err
}
func (l *pgLease) Release(ctx context.Context) error {
	_, err := l.store.pool.Exec(ctx, `DELETE FROM terminal_presence WHERE session_ref=$1 AND terminal_id=$2 AND generation=$3`, l.ref, l.terminal, l.generation)
	return err
}
func (s *PGStore) List(ctx context.Context, ref string) ([]Entry, error) {
	rows, err := s.pool.Query(ctx, `SELECT terminal_id,kind,renderers FROM terminal_presence WHERE session_ref=$1 AND expires_at>statement_timestamp() ORDER BY terminal_id`, ref)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var entries []Entry
	for rows.Next() {
		e := Entry{SessionRef: ref}
		if err := rows.Scan(&e.TerminalID, &e.Kind, &e.Renderers); err != nil {
			return nil, err
		}
		entries = append(entries, e)
	}
	return entries, rows.Err()
}

func (s *PGStore) Sweep(ctx context.Context) error {
	// Bound work per tick. Competing replicas skip rows being renewed or reclaimed.
	if _, err := s.pool.Exec(ctx, `DELETE FROM terminal_presence WHERE ctid IN
 (SELECT ctid FROM terminal_presence WHERE expires_at<=statement_timestamp() ORDER BY expires_at LIMIT 2048 FOR UPDATE SKIP LOCKED)`); err != nil {
		return err
	}
	rows, err := s.pool.Query(ctx, `SELECT session_ref,count(*) FROM terminal_presence WHERE expires_at>statement_timestamp() GROUP BY session_ref`)
	if err != nil {
		return err
	}
	defer rows.Close()
	counts := make(map[string]float64)
	for rows.Next() {
		var ref string
		var n int64
		if err := rows.Scan(&ref, &n); err != nil {
			return err
		}
		counts[ref] = float64(n)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	publishCounts(counts)
	return nil
}
