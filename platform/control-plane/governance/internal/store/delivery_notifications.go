package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// ListenRunSchedules uses a dedicated session. LISTEN state must neither leak
// to a pool borrower nor consume the last lease from a small query pool.
// Notifications are empty invalidation hints. An initial wake covers inserts
// committed between the caller's first poll and the LISTEN acknowledgement.
func (s *Store) ListenRunSchedules(ctx context.Context, wake chan<- struct{}) error {
	cfg := s.pool.Config().ConnConfig
	start, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := pgx.ConnectConfig(start, cfg)
	if err != nil {
		return err
	}
	defer func() {
		closeCtx, finish := context.WithTimeout(context.Background(), time.Second)
		defer finish()
		_ = conn.Close(closeCtx)
	}()
	if _, err = conn.Exec(start, "LISTEN lumo_governance_run_ready"); err != nil {
		return err
	}
	cancel()
	for ctx.Err() == nil {
		select {
		case wake <- struct{}{}:
		default:
		}
		if _, err = conn.WaitForNotification(ctx); err != nil {
			return err
		}
	}
	return ctx.Err()
}
