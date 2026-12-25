package store

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5"
)

// LatestThreadRound is a read-only cursor; admission still atomically enforces
// the next round, current identity and idle state under the Thread lock.
func (s *Store) LatestThreadRound(ctx context.Context, realm, threadID string) (ThreadRoundReceipt, error) {
	row, err := scanThreadRound(s.pg.QueryRow(ctx, `SELECT `+threadRoundColumns+` FROM thread_rounds WHERE realm=$1 AND thread_id=$2 ORDER BY attempt DESC LIMIT 1`, realm, threadID))
	if errors.Is(err, pgx.ErrNoRows) {
		return ThreadRoundReceipt{}, ErrThreadRoundNotFound
	}
	return row, err
}
