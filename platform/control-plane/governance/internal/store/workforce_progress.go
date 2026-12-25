package store

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

type WorkforceProgressPage struct {
	Items        []domain.WorkforceProgressItem             `json:"items"`
	Summary      domain.WorkforceProgressSummary            `json:"summary"`
	SummaryScope string                                     `json:"summary_scope"`
	ByWorkerKind map[string]domain.WorkforceProgressSummary `json:"by_worker_kind"`
	NextCursor   string                                     `json:"next_cursor"`
}

// All rows and their latest run/checkpoint are read from one repeatable-read
// snapshot. Supervisory scope never replaces task ACLs. The server's normal
// project/OPA decision may further narrow this set, before summary or pagination.
func (s *Store) WorkforceProgressSnapshot(ctx context.Context, realm, userID string, all, department, admin bool, project ...string) ([]domain.WorkforceProgressItem, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var now time.Time
	if err := tx.QueryRow(ctx, `SELECT CURRENT_TIMESTAMP`).Scan(&now); err != nil {
		return nil, err
	}
	// Non-admin callers cannot request realm-wide "all", while dept_manager
	// keeps department visibility across their managed department subtree.
	if !admin {
		all = false
	}
	query, args := delegationVisibilityQuery(realm, userID, all, department)
	if len(project) > 0 && project[0] != "" {
		args = append(args, project[0])
		query += fmt.Sprintf(" AND t.project_id=$%d", len(args))
	}
	rows, err := tx.Query(ctx, query+` ORDER BY t.created_at DESC,t.id DESC`, args...)
	if err != nil {
		return nil, err
	}
	tasks := []domain.DelegatedTask{}
	for rows.Next() {
		var task domain.DelegatedTask
		if err := scanDelegatedTask(rows, &task); err != nil {
			rows.Close()
			return nil, err
		}
		tasks = append(tasks, task)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	items, err := taskProgressItems(ctx, tx, realm, tasks, now)
	if err != nil {
		return nil, err
	}
	return items, tx.Commit(ctx)
}

// Cursor identity includes normalized predicates. The cursor never conveys
// authority: every request rebuilds current authorized rows and scope totals.
func WorkforceProgressCursor(realm, userID, scope string, filter domain.WorkforceProgressFilter, cursor string) (func(domain.DelegatedTask) bool, func(domain.DelegatedTask) string, error) {
	boundary, identity, err := workforceBoundary(realm, userID, scope, filter, cursor)
	if err != nil {
		return nil, nil, err
	}
	after := func(task domain.DelegatedTask) bool {
		return cursor == "" || task.CreatedAt.Before(boundary.Created) || task.CreatedAt.Equal(boundary.Created) && task.ID < boundary.ID
	}
	encode := func(task domain.DelegatedTask) string {
		return encodeWorkforceCursor(identity, task.CreatedAt, task.ID)
	}
	return after, encode, nil
}

func workforceBoundary(realm, userID, scope string, filter domain.WorkforceProgressFilter, cursor string) (delegationCursor, string, error) {
	filter.Normalize()
	if err := filter.Validate(); err != nil {
		return delegationCursor{}, "", fmt.Errorf("%w: %v", ErrBadRequest, err)
	}
	raw, _ := json.Marshal([]any{realm, userID, scope, filter})
	hash := sha256.Sum256(raw)
	identity := hex.EncodeToString(hash[:])
	var boundary delegationCursor
	if cursor != "" {
		if len(cursor) > 4096 {
			return delegationCursor{}, "", fmt.Errorf("%w: invalid workforce cursor", ErrBadRequest)
		}
		decoded, err := base64.RawURLEncoding.DecodeString(cursor)
		if err != nil || json.Unmarshal(decoded, &boundary) != nil || boundary.Version != 2 || boundary.Scope != identity || boundary.Created.IsZero() || boundary.ID == "" || len(boundary.ID) > 200 {
			return delegationCursor{}, "", fmt.Errorf("%w: invalid workforce cursor or changed filters", ErrBadRequest)
		}
	}
	return boundary, identity, nil
}

func encodeWorkforceCursor(identity string, created time.Time, id string) string {
	data, _ := json.Marshal(delegationCursor{Version: 2, Scope: identity, Created: created, ID: id})
	return base64.RawURLEncoding.EncodeToString(data)
}

// BuildWorkforceProgressPage receives only authorized snapshot rows. Filtering,
// complete-scope counts and groups precede the cursor/limit, including on the
// last or empty continuation page. No percentage implies task completion.
func BuildWorkforceProgressPage(items []domain.WorkforceProgressItem, filter domain.WorkforceProgressFilter, limit int, after func(domain.DelegatedTask) bool, encode func(domain.DelegatedTask) string) WorkforceProgressPage {
	page := WorkforceProgressPage{Items: make([]domain.WorkforceProgressItem, 0, min(len(items), limit)), SummaryScope: "filtered_scope",
		ByWorkerKind: map[string]domain.WorkforceProgressSummary{"employee": {}, "agent": {}, "unassigned": {}}}
	for i := range items {
		item := &items[i]
		if !filter.Matches(*item) {
			continue
		}
		page.Summary.Add(item)
		kind := domain.WorkforceWorkerKind(item.Task)
		group := page.ByWorkerKind[kind]
		group.Add(item)
		page.ByWorkerKind[kind] = group
		// Count the remaining authorized rows after the page fills, without
		// retaining copies of the entire snapshot for each worker group.
		if page.NextCursor != "" || !after(item.Task) {
			continue
		}
		if len(page.Items) == limit {
			page.NextCursor = encode(page.Items[len(page.Items)-1].Task)
			continue
		}
		page.Items = append(page.Items, *item)
	}
	return page
}
