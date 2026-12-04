package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

const personalInboxDDL = `
CREATE TABLE IF NOT EXISTS governance_inbox_reads (
 realm TEXT NOT NULL, user_id TEXT NOT NULL, task_id TEXT NOT NULL,
 revision TEXT NOT NULL, read_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(realm,user_id,task_id,revision),
 FOREIGN KEY(realm,user_id) REFERENCES governance_users(realm,id) ON DELETE CASCADE,
 FOREIGN KEY(task_id) REFERENCES governance_delegation_tasks(id) ON DELETE CASCADE
);
DO $$ BEGIN
 LOCK TABLE governance_inbox_reads IN ACCESS EXCLUSIVE MODE;
 IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='governance_inbox_reads'::regclass AND contype='p' AND array_length(conkey,1)=3) THEN
  ALTER TABLE governance_inbox_reads DROP CONSTRAINT governance_inbox_reads_pkey;
  ALTER TABLE governance_inbox_reads ADD PRIMARY KEY(realm,user_id,task_id,revision);
 END IF;
END $$;`

type InboxEntry struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	ProjectID string    `json:"projectId,omitempty"`
	Category  string    `json:"category"`
	Revision  string    `json:"revision"`
	Urgent    bool      `json:"urgent"`
	Read      bool      `json:"read"`
	CreatedAt time.Time `json:"-"`
}

// InboxEntries projects current authorized task state. Read markers grant no
// task access and never decide completion, review or assignment.
func InboxEntries(items []domain.WorkforceProgressItem, userID string) []InboxEntry {
	out := []InboxEntry{}
	seen := map[string]bool{}
	for _, item := range items {
		task := item.Task
		if seen[task.ID] || task.BusinessState == domain.BusinessDone || task.BusinessState == domain.BusinessArchived || task.State == domain.DelegationCancelled {
			continue
		}
		category := ""
		switch {
		case item.Health.AwaitingReview && task.RequesterUserID == userID && task.AssigneeUserID != userID:
			category = "review"
		case task.AssigneeUserID == userID:
			category = "assigned"
		case item.Health.Blocked:
			category = "help"
		}
		if category == "" {
			continue
		}
		seen[task.ID] = true
		var revision int64
		if item.Progress != nil {
			revision = item.Progress.Revision
		}
		var runID string
		if item.Run != nil {
			runID = item.Run.ID
		}
		raw, _ := json.Marshal([]any{"lumo.inbox/v1", task.ID, task.UpdatedAt, task.Title, task.ProjectID, task.State, task.BusinessState, task.AssigneeUserID, task.RequesterUserID, category, revision, runID, item.Health})
		digest := sha256.Sum256(raw)
		out = append(out, InboxEntry{ID: task.ID, Title: task.Title, ProjectID: task.ProjectID, Category: category, Revision: hex.EncodeToString(digest[:]), Urgent: item.Health.Overdue || item.Health.Blocked || item.Health.Stale, CreatedAt: task.CreatedAt})
	}
	return out
}

// Only IDs already returned by the current authorization projection are read.
func (s *Store) ApplyInboxReads(ctx context.Context, realm, userID string, entries []InboxEntry) error {
	ids := make([]string, len(entries))
	revisions := make([]string, len(entries))
	for i := range entries {
		ids[i] = entries[i].ID
		revisions[i] = entries[i].Revision
	}
	rows, err := s.pool.Query(ctx, `SELECT r.task_id,r.revision FROM governance_inbox_reads r
JOIN unnest($3::text[],$4::text[]) AS current(task_id,revision) ON r.task_id=current.task_id AND r.revision=current.revision
WHERE r.realm=$1 AND r.user_id=$2`, realm, userID, ids, revisions)
	if err != nil {
		return err
	}
	defer rows.Close()
	reads := map[string]string{}
	for rows.Next() {
		var id, revision string
		if err := rows.Scan(&id, &revision); err != nil {
			return err
		}
		reads[id] = revision
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range entries {
		entries[i].Read = reads[entries[i].ID] == entries[i].Revision
	}
	return nil
}

// Exact-revision markers are append-only and idempotent. A delayed request
// neither hides a later change nor overwrites its already acknowledged read.
func (s *Store) MarkInboxRead(ctx context.Context, realm, userID, taskID, revision string) error {
	if len(revision) != 64 {
		return ErrBadRequest
	}
	if _, err := hex.DecodeString(revision); err != nil {
		return ErrBadRequest
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO governance_inbox_reads(realm,user_id,task_id,revision) VALUES($1,$2,$3,$4)
ON CONFLICT(realm,user_id,task_id,revision) DO NOTHING`, realm, userID, taskID, revision)
	return err
}
