package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

type PublishedMemoryRef struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}

// ResolvePublishedMemory treats a search/index reference as untrusted. Only the
// exact current, accepted, still-authorized revision can become response text.
func (s *Store) ResolvePublishedMemory(ctx context.Context, realm, project, actor, id string, revision int64, admin bool) (*domain.ProjectMemory, error) {
	memories, err := s.ResolvePublishedMemories(ctx, realm, project, actor, []PublishedMemoryRef{{ID: id, Revision: revision}}, admin)
	if err != nil || len(memories) == 0 {
		return nil, err
	}
	return &memories[0], nil
}

// ResolvePublishedMemories must run after ALL remote authorization awaits for a
// response. One post-RPC snapshot covers the entire batch, including task grants,
// trusted history, source digests and Space incarnations. Separate transactions
// per item would let later awaits invalidate an already accumulated response.
func (s *Store) ResolvePublishedMemories(ctx context.Context, realm, project, actor string, refs []PublishedMemoryRef, admin bool) ([]domain.ProjectMemory, error) {
	visible := []domain.ProjectMemory{}
	if len(refs) > 200 {
		return nil, ErrBadRequest
	}
	ids, seen := make([]string, 0, len(refs)), map[string]bool{}
	for _, ref := range refs {
		if !validCollaborationID(ref.ID, false) || ref.Revision < 1 || seen[ref.ID] {
			return nil, ErrBadRequest
		}
		seen[ref.ID] = true
		ids = append(ids, ref.ID)
	}
	if len(ids) == 0 {
		return visible, nil
	}
	// Acquire the organization lock before starting the repeatable-read
	// transaction: a SELECT that waits on an advisory lock already establishes
	// its transaction snapshot, which would otherwise predate the revocation.
	tx, cleanup, err := s.beginMemoryReadSnapshot(ctx, realm)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	rows, err := tx.Query(ctx, `SELECT t.id FROM governance_delegation_tasks t WHERE t.realm=$1 AND t.id IN (SELECT task_id FROM governance_project_memories WHERE realm=$1 AND project_id=$2 AND id=ANY($3::text[])) ORDER BY t.id FOR SHARE OF t`, realm, project, ids)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	rows, err = tx.Query(ctx, `SELECT `+projectMemoryColumns+` FROM governance_project_memories m WHERE realm=$1 AND project_id=$2 AND id=ANY($3::text[]) ORDER BY id FOR SHARE`, realm, project, ids)
	if err != nil {
		return nil, err
	}
	current := map[string]domain.ProjectMemory{}
	for rows.Next() {
		var m domain.ProjectMemory
		if err = scanProjectMemory(rows, &m); err != nil {
			rows.Close()
			return nil, err
		}
		current[m.ID] = m
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	for _, ref := range refs {
		m, exists := current[ref.ID]
		if !exists || m.Revision != ref.Revision || m.State != "published" || (m.ExpiresAt != nil && !m.ExpiresAt.After(time.Now())) {
			continue
		}
		if err = authorizeCollaborationTx(ctx, tx, realm, m.TaskID, actor, admin, false); err != nil {
			if errors.Is(err, ErrForbidden) || errors.Is(err, ErrNotFound) {
				continue
			}
			return nil, err
		}
		if err = memorySourceTx(ctx, tx, &m, true); err != nil {
			if errors.Is(err, ErrForbidden) || errors.Is(err, ErrConflict) || errors.Is(err, ErrNotFound) {
				continue
			}
			return nil, err
		}
		visible = append(visible, m)
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	// Expiration is wall-clock based, so an early item can expire while the
	// rest of this batch is checked even though its database snapshot is stable.
	now, unexpired := time.Now(), visible[:0]
	for _, m := range visible {
		if m.ExpiresAt == nil || m.ExpiresAt.After(now) {
			unexpired = append(unexpired, m)
		}
	}
	return unexpired, nil
}

// The session lock bridges lock acquisition and the new transaction snapshot.
// Keep its connection exclusively checked out until rollback/commit AND unlock
// finish. Failed or cancelled cleanup discards the connection, never returning
// a possibly locked session to the pool.
func (s *Store) beginMemoryReadSnapshot(ctx context.Context, realm string) (pgx.Tx, func(), error) {
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		return nil, nil, err
	}
	var tx pgx.Tx
	locked := false
	cleanup := func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		clean := locked
		if tx != nil {
			if err := tx.Rollback(cleanupCtx); err != nil && !errors.Is(err, pgx.ErrTxClosed) {
				clean = false
			}
		}
		if clean {
			var unlocked bool
			err := conn.QueryRow(cleanupCtx, `SELECT pg_advisory_unlock(hashtextextended('lumo:organization:' || $1, 0))`, realm).Scan(&unlocked)
			clean = err == nil && unlocked
		}
		if !clean {
			// A cancelled lock call may have acquired the lock even if its
			// response was lost. Closing the session releases all its locks.
			_ = conn.Hijack().Close(cleanupCtx)
			return
		}
		conn.Release()
	}
	if _, err = conn.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended('lumo:organization:' || $1, 0))`, realm); err != nil {
		cleanup()
		return nil, nil, err
	}
	locked = true
	tx, err = conn.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		cleanup()
		return nil, nil, err
	}
	return tx, cleanup, nil
}
