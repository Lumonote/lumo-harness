package store

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

const collaborationRecordsDDL = `
CREATE TABLE IF NOT EXISTS governance_conversation_task_links (
 id TEXT PRIMARY KEY, realm TEXT NOT NULL, created_by TEXT NOT NULL,
 conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('session','room')),
 conversation_id TEXT NOT NULL, role_id TEXT NOT NULL DEFAULT '',
 task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL CHECK(visibility IN ('private','project')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(realm,created_by,conversation_kind,conversation_id,role_id,task_id)
);
CREATE INDEX IF NOT EXISTS governance_conversation_task_links_personal ON governance_conversation_task_links(realm,created_by,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS governance_conversation_task_links_project ON governance_conversation_task_links(realm,project_id,visibility,created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS governance_project_memories (
 id TEXT PRIMARY KEY, realm TEXT NOT NULL, project_id TEXT NOT NULL, space_id TEXT NOT NULL,
 task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id),
 run_id TEXT NOT NULL REFERENCES governance_task_runs(id), artifact_id TEXT NOT NULL DEFAULT '',
 source_sha256 TEXT NOT NULL CHECK(source_sha256 ~ '^[0-9a-f]{64}$'),
 author TEXT NOT NULL, node_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, text TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'candidate' CHECK(state IN ('candidate','published','withdrawn','superseded')),
 revision BIGINT NOT NULL DEFAULT 1 CHECK(revision>0), created_by TEXT NOT NULL, reviewed_by TEXT NOT NULL DEFAULT '',
 supersedes_id TEXT NOT NULL DEFAULT '', expires_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 published_at TIMESTAMPTZ, withdrawn_at TIMESTAMPTZ, withdrawn_by TEXT NOT NULL DEFAULT '', withdraw_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS governance_project_memories_page ON governance_project_memories(realm,project_id,state,created_at DESC,id DESC);
ALTER TABLE governance_project_memories ADD COLUMN IF NOT EXISTS request_key TEXT NOT NULL DEFAULT '';
ALTER TABLE governance_project_memories ADD COLUMN IF NOT EXISTS request_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE governance_project_memories ADD COLUMN IF NOT EXISTS space_incarnation UUID;
CREATE UNIQUE INDEX IF NOT EXISTS governance_project_memory_requests ON governance_project_memories(realm,created_by,request_key) WHERE request_key<>'';
`

// These dependent schemas use the same initialization transaction and lock as
// the core governance schema, preserving atomic startup for all replicas.
func initTaskCollaborationSchema(ctx context.Context, tx pgx.Tx) error {
	for _, schema := range []struct{ name, ddl string }{
		{"task results", taskResultsDDL},
		{"collaboration records", collaborationRecordsDDL},
		{"task progress", taskProgressDDL},
		{"task questions", taskQuestionsDDL},
		{"runtime questions", runtimeQuestionsDDL},
		{"task scheduling", taskSchedulingDDL},
		{"run delivery leases", runDeliveryDDL},
		{"delivery turns", deliveryTurnsDDL},
		{"delegation receipts", delegationReceiptsDDL},
		{"project plans", projectPlanDDL},
		{"project operations", projectOperationsDDL},
		{"manager notifications", managerNoticesDDL},
		{"progress facts", progressFactsDDL},
	} {
		if _, err := tx.Exec(ctx, schema.ddl); err != nil {
			return fmt.Errorf("initialize %s: %w", schema.name, err)
		}
	}
	return nil
}

func validCollaborationID(value string, optional bool) bool {
	if value == "" {
		return optional
	}
	if len(value) > 200 || strings.TrimSpace(value) != value {
		return false
	}
	return !strings.ContainsAny(value, "\x00\r\n\t")
}

// The gateway identity is necessary, but stale role headers must not keep a
// disabled user or a revoked delegation role authorized for cached references.
func (s *Store) CollaborationPrincipalActive(ctx context.Context, realm, actor string, admin bool) (bool, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var active bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_users WHERE realm=$1 AND id=$2 AND status='active')`, realm, actor).Scan(&active); err != nil {
		return false, err
	}
	if !active {
		return false, nil
	}
	if err = requireCurrentArtifactRole(ctx, tx, realm, actor); err != nil {
		if errors.Is(err, ErrForbidden) {
			return false, nil
		}
		return false, err
	}
	if admin {
		if err = requireCurrentRolePolicyAdmin(ctx, tx, realm, actor); err != nil {
			if errors.Is(err, ErrForbidden) {
				return false, nil
			}
			return false, err
		}
	}
	return true, tx.Commit(ctx)
}

func authorizeCollaborationTx(ctx context.Context, tx pgx.Tx, realm, taskID, actor string, admin, contributor bool) error {
	var active bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_users WHERE realm=$1 AND id=$2 AND status='active')`, realm, actor).Scan(&active); err != nil {
		return err
	}
	if !active {
		return ErrForbidden
	}
	if err := requireCurrentArtifactRole(ctx, tx, realm, actor); err != nil {
		return err
	}
	if admin {
		if err := requireCurrentRolePolicyAdmin(ctx, tx, realm, actor); err != nil {
			return err
		}
	} else {
		access, err := taskAccess(ctx, tx, realm, taskID, actor)
		if err != nil {
			return err
		}
		if access == "" || (contributor && access != "contributor") {
			return ErrForbidden
		}
	}
	var project string
	if err := tx.QueryRow(ctx, `SELECT project_id FROM governance_delegation_tasks WHERE realm=$1 AND id=$2`, realm, taskID).Scan(&project); err != nil {
		return err
	}
	if project != "" {
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM projects p WHERE p.id=$1 AND p.realm=$2 AND p.status='active' AND ($4::boolean OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=p.id AND m.user_id=$3)))`, project, realm, actor, admin).Scan(&active); err != nil {
			return err
		}
		if !active {
			return ErrForbidden
		}
	}
	return nil
}

func (s *Store) SaveCollaborationLink(ctx context.Context, link domain.CollaborationLink, admin bool) (domain.CollaborationLink, error) {
	if link.Visibility == "" {
		link.Visibility = "private"
	}
	if (link.ConversationKind != "session" && link.ConversationKind != "room") || !validCollaborationID(link.ConversationID, false) || !validCollaborationID(link.RoleID, true) || !validCollaborationID(link.TaskID, false) || (link.Visibility != "private" && link.Visibility != "project") {
		return link, fmt.Errorf("%w: invalid conversation link", ErrBadRequest)
	}
	tx, err := s.beginOrganizationChange(ctx, link.Realm)
	if err != nil {
		return link, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	err = tx.QueryRow(ctx, `SELECT project_id,title FROM governance_delegation_tasks WHERE realm=$1 AND id=$2 FOR UPDATE`, link.Realm, link.TaskID).Scan(&link.ProjectID, &link.Title)
	if errors.Is(err, pgx.ErrNoRows) {
		return link, ErrNotFound
	}
	if err != nil {
		return link, err
	}
	if link.Visibility == "project" && link.ProjectID == "" {
		return link, fmt.Errorf("%w: project visibility requires a project task", ErrBadRequest)
	}
	if err = authorizeCollaborationTx(ctx, tx, link.Realm, link.TaskID, link.CreatedBy, admin, false); err != nil {
		return link, err
	}
	err = tx.QueryRow(ctx, `INSERT INTO governance_conversation_task_links(id,realm,created_by,conversation_kind,conversation_id,role_id,task_id,project_id,visibility)
VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
ON CONFLICT(realm,created_by,conversation_kind,conversation_id,role_id,task_id) DO UPDATE SET visibility=EXCLUDED.visibility
RETURNING id,created_at`, link.ID, link.Realm, link.CreatedBy, link.ConversationKind, link.ConversationID, link.RoleID, link.TaskID, link.ProjectID, link.Visibility).Scan(&link.ID, &link.CreatedAt)
	if err != nil {
		return link, err
	}
	return link, tx.Commit(ctx)
}

func collaborationPageCursor(scopeValues any, cursor string) (delegationCursor, string, error) {
	raw, _ := json.Marshal(scopeValues)
	hash := sha256.Sum256(raw)
	scope := hex.EncodeToString(hash[:])
	var value delegationCursor
	if cursor != "" {
		if len(cursor) > 4096 {
			return value, scope, fmt.Errorf("%w: invalid cursor", ErrBadRequest)
		}
		raw, err := base64.RawURLEncoding.DecodeString(cursor)
		if err != nil || json.Unmarshal(raw, &value) != nil || value.Version != 1 || value.Scope != scope || value.Created.IsZero() || !validCollaborationID(value.ID, false) {
			return value, scope, fmt.Errorf("%w: invalid cursor", ErrBadRequest)
		}
	}
	return value, scope, nil
}

func encodeCollaborationCursor(scope string, created time.Time, id string) string {
	raw, _ := json.Marshal(delegationCursor{Version: 1, Scope: scope, Created: created, ID: id})
	return base64.RawURLEncoding.EncodeToString(raw)
}

func (s *Store) CollaborationLinksPage(ctx context.Context, realm, user string, filter domain.CollaborationLinkFilter, cursor string, limit int) ([]domain.CollaborationLink, string, error) {
	after, scope, err := collaborationPageCursor([]any{"links", realm, user, filter}, cursor)
	if err != nil {
		return nil, "", err
	}
	if limit < 1 || limit > 200 {
		return nil, "", ErrBadRequest
	}
	query := `SELECT l.id,l.realm,l.created_by,l.conversation_kind,l.conversation_id,l.role_id,l.task_id,l.project_id,l.visibility,t.title,l.created_at FROM governance_conversation_task_links l JOIN governance_delegation_tasks t ON t.realm=l.realm AND t.id=l.task_id WHERE l.realm=$1`
	args := []any{realm}
	add := func(clause string, value any) { args = append(args, value); query += fmt.Sprintf(clause, len(args)) }
	if filter.ProjectID == "" {
		add(" AND l.created_by=$%d", user)
	} else {
		add(" AND l.project_id=$%d AND l.visibility='project'", filter.ProjectID)
	}
	if filter.ConversationKind != "" {
		add(" AND l.conversation_kind=$%d", filter.ConversationKind)
	}
	if filter.ConversationID != "" {
		add(" AND l.conversation_id=$%d", filter.ConversationID)
	}
	if filter.RoleID != nil {
		add(" AND l.role_id=$%d", *filter.RoleID)
	}
	if cursor != "" {
		args = append(args, after.Created, after.ID)
		query += fmt.Sprintf(" AND (l.created_at,l.id)<($%d,$%d)", len(args)-1, len(args))
	}
	args = append(args, limit+1)
	query += fmt.Sprintf(" ORDER BY l.created_at DESC,l.id DESC LIMIT $%d", len(args))
	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	out := []domain.CollaborationLink{}
	for rows.Next() {
		var link domain.CollaborationLink
		if err = rows.Scan(&link.ID, &link.Realm, &link.CreatedBy, &link.ConversationKind, &link.ConversationID, &link.RoleID, &link.TaskID, &link.ProjectID, &link.Visibility, &link.Title, &link.CreatedAt); err != nil {
			return nil, "", err
		}
		out = append(out, link)
	}
	if err = rows.Err(); err != nil {
		return nil, "", err
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
		last := out[len(out)-1]
		next = encodeCollaborationCursor(scope, last.CreatedAt, last.ID)
	}
	return out, next, nil
}

const projectMemoryColumns = `m.id,m.realm,m.project_id,m.space_id,m.task_id,m.run_id,m.artifact_id,m.source_sha256,m.author,m.node_id,m.title,m.text,m.state,m.revision,m.created_by,m.reviewed_by,m.supersedes_id,m.expires_at,m.created_at,m.updated_at,m.published_at,m.withdrawn_at,m.withdrawn_by,m.withdraw_reason,COALESCE(m.space_incarnation::text,'')`

func scanProjectMemory(row rowScanner, m *domain.ProjectMemory) error {
	return row.Scan(&m.ID, &m.Realm, &m.ProjectID, &m.SpaceID, &m.TaskID, &m.RunID, &m.ArtifactID, &m.SourceSHA256, &m.Author, &m.NodeID, &m.Title, &m.Text, &m.State, &m.Revision, &m.CreatedBy, &m.ReviewedBy, &m.SupersedesID, &m.ExpiresAt, &m.CreatedAt, &m.UpdatedAt, &m.PublishedAt, &m.WithdrawnAt, &m.WithdrawnBy, &m.WithdrawReason, &m.SpaceIncarnation)
}

// Source validity is applied on every read, not copied from publication time.
// Results are immutable in the existing result store; artifacts additionally
// require the exact digest and a live, ready reference.
const projectMemoryLiveSource = ` EXISTS(SELECT 1 FROM governance_delegation_tasks t JOIN governance_task_runs r ON r.realm=t.realm AND r.task_id=t.id JOIN governance_task_results e ON e.realm=r.realm AND e.task_id=t.id AND e.run_id=r.id
WHERE t.realm=m.realm AND t.id=m.task_id AND t.project_id=m.project_id AND r.id=m.run_id AND r.state='COMPLETED' AND e.payload->>'state'='COMPLETED'
AND r.attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=m.realm AND task_id=m.task_id)
AND (m.state<>'published' OR t.business_state='DONE')
AND EXISTS(SELECT 1 FROM project_spaces ps WHERE ps.realm=m.realm AND ps.project_id=m.project_id AND ps.space_id=m.space_id AND ps.incarnation=m.space_incarnation)
AND (m.artifact_id='' OR EXISTS(SELECT 1 FROM governance_task_artifacts a WHERE a.realm=m.realm AND a.task_id=m.task_id AND a.run_id=m.run_id AND a.id=m.artifact_id AND a.status='ready' AND a.revoked_at IS NULL AND a.sha256=m.source_sha256)))`

func (s *Store) GetProjectMemory(ctx context.Context, realm, project, id string) (domain.ProjectMemory, error) {
	var m domain.ProjectMemory
	err := scanProjectMemory(s.pool.QueryRow(ctx, `SELECT `+projectMemoryColumns+` FROM governance_project_memories m WHERE m.realm=$1 AND m.project_id=$2 AND m.id=$3`, realm, project, id), &m)
	if errors.Is(err, pgx.ErrNoRows) {
		return m, ErrNotFound
	}
	return m, err
}

// Capture this before Space permission resolution, then recheck it under the
// write transaction. Same textual IDs can belong to a newly created Space.
func (s *Store) ProjectMemorySpaceIncarnation(ctx context.Context, realm, project, space string) (string, error) {
	var incarnation string
	err := s.pool.QueryRow(ctx, `SELECT incarnation::text FROM project_spaces WHERE realm=$1 AND project_id=$2 AND space_id=$3`, realm, project, space).Scan(&incarnation)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return incarnation, err
}

func requireMemorySpaceIncarnationTx(ctx context.Context, tx pgx.Tx, m domain.ProjectMemory) error {
	if m.SpaceIncarnation == "" {
		return fmt.Errorf("%w: memory has no attested Space incarnation", ErrConflict)
	}
	var incarnation string
	err := tx.QueryRow(ctx, `SELECT incarnation::text FROM project_spaces WHERE realm=$1 AND project_id=$2 AND space_id=$3 FOR SHARE`, m.Realm, m.ProjectID, m.SpaceID).Scan(&incarnation)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	if incarnation != m.SpaceIncarnation {
		return fmt.Errorf("%w: memory belongs to a different Space incarnation", ErrConflict)
	}
	return nil
}

func memorySourceTx(ctx context.Context, tx pgx.Tx, m *domain.ProjectMemory, requireAccepted bool) error {
	var project, state, worker, node string
	var current bool
	var payload []byte
	err := tx.QueryRow(ctx, `SELECT t.project_id,COALESCE(t.business_state,''),r.worker_id,r.assigned_node_id,r.attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=$1 AND task_id=$2),e.payload
FROM governance_delegation_tasks t JOIN governance_task_runs r ON r.realm=t.realm AND r.task_id=t.id JOIN governance_task_results e ON e.realm=r.realm AND e.run_id=r.id AND e.task_id=t.id
WHERE t.realm=$1 AND t.id=$2 AND r.id=$3 AND r.state='COMPLETED' AND e.payload->>'state'='COMPLETED'`, m.Realm, m.TaskID, m.RunID).Scan(&project, &state, &worker, &node, &current, &payload)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: completed source result required", ErrConflict)
	}
	if err != nil {
		return err
	}
	if project != m.ProjectID || !current || (requireAccepted && state != domain.BusinessDone) {
		return fmt.Errorf("%w: source must be current and accepted before publication", ErrConflict)
	}
	if requireAccepted {
		if err = requireCurrentTrustedMemorySourceTx(ctx, tx, m.Realm, m.TaskID); err != nil {
			return err
		}
	}
	if err = requireMemorySpaceIncarnationTx(ctx, tx, *m); err != nil {
		return err
	}
	m.Author, m.NodeID = worker, node
	hash := sha256.Sum256(payload)
	digest := hex.EncodeToString(hash[:])
	if m.ArtifactID != "" {
		err = tx.QueryRow(ctx, `SELECT sha256,created_by FROM governance_task_artifacts WHERE realm=$1 AND task_id=$2 AND run_id=$3 AND id=$4 AND status='ready' AND revoked_at IS NULL`, m.Realm, m.TaskID, m.RunID, m.ArtifactID).Scan(&digest, &m.Author)
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("%w: ready source artifact required", ErrConflict)
		}
		if err != nil {
			return err
		}
	}
	if !taskArtifactHash.MatchString(digest) || (m.SourceSHA256 != "" && m.SourceSHA256 != digest) {
		return fmt.Errorf("%w: source digest changed", ErrConflict)
	}
	m.SourceSHA256 = digest
	return nil
}

func authorizeSupersededMemoryTx(ctx context.Context, tx pgx.Tx, m domain.ProjectMemory, actor string, admin bool) error {
	var priorTask string
	err := tx.QueryRow(ctx, `SELECT task_id FROM governance_project_memories WHERE realm=$1 AND project_id=$2 AND space_id=$3 AND id=$4 AND state='published' AND space_incarnation=$5::uuid`, m.Realm, m.ProjectID, m.SpaceID, m.SupersedesID, m.SpaceIncarnation).Scan(&priorTask)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: superseded memory must be published in the same project and Space", ErrConflict)
	}
	if err != nil {
		return err
	}
	return authorizeTaskActionTx(ctx, tx, m.Realm, priorTask, actor, "publish", admin)
}

func (s *Store) CreateProjectMemory(ctx context.Context, m domain.ProjectMemory, admin bool) (domain.ProjectMemory, error) {
	m.Title, m.Text = strings.TrimSpace(m.Title), strings.TrimSpace(m.Text)
	if !validCollaborationID(m.RequestKey, true) || !validCollaborationID(m.ProjectID, false) || !validCollaborationID(m.SpaceID, false) || !validCollaborationID(m.TaskID, false) || !validCollaborationID(m.RunID, false) || !validCollaborationID(m.ArtifactID, true) || !validCollaborationID(m.SupersedesID, true) || m.Title == "" || len([]rune(m.Title)) > 240 || m.Text == "" || len(m.Text) > 16<<10 || (m.ExpiresAt != nil && !m.ExpiresAt.After(time.Now())) {
		return m, fmt.Errorf("%w: invalid memory candidate", ErrBadRequest)
	}
	var expiry any
	if m.ExpiresAt != nil {
		expiry = m.ExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	payload, _ := json.Marshal([]any{m.ProjectID, m.TaskID, m.RunID, m.ArtifactID, m.SpaceID, m.Title, m.Text, m.SupersedesID, expiry})
	hash := sha256.Sum256(payload)
	requestHash := hex.EncodeToString(hash[:])
	tx, err := s.beginOrganizationChange(ctx, m.Realm)
	if err != nil {
		return m, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var locked string
	if err = tx.QueryRow(ctx, `SELECT id FROM governance_delegation_tasks WHERE realm=$1 AND id=$2 FOR UPDATE`, m.Realm, m.TaskID).Scan(&locked); errors.Is(err, pgx.ErrNoRows) {
		return m, ErrNotFound
	}
	if err != nil {
		return m, err
	}
	if err = authorizeCollaborationTx(ctx, tx, m.Realm, m.TaskID, m.CreatedBy, admin, true); err != nil {
		return m, err
	}
	if m.RequestKey != "" {
		var priorID, priorHash string
		err = tx.QueryRow(ctx, `SELECT id,request_hash FROM governance_project_memories WHERE realm=$1 AND created_by=$2 AND request_key=$3`, m.Realm, m.CreatedBy, m.RequestKey).Scan(&priorID, &priorHash)
		if err == nil {
			if priorHash != requestHash {
				return m, fmt.Errorf("%w: memory request key reused with different content", ErrConflict)
			}
			authorizedIncarnation := m.SpaceIncarnation
			if err = scanProjectMemory(tx.QueryRow(ctx, `SELECT `+projectMemoryColumns+` FROM governance_project_memories m WHERE id=$1`, priorID), &m); err != nil {
				return m, err
			}
			if m.SpaceIncarnation == "" || m.SpaceIncarnation != authorizedIncarnation {
				return m, fmt.Errorf("%w: memory request belongs to a different Space incarnation", ErrConflict)
			}
			if err = memorySourceTx(ctx, tx, &m, m.State == "published"); err != nil {
				return m, err
			}
			return m, tx.Commit(ctx)
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return m, err
		}
	}
	if err = memorySourceTx(ctx, tx, &m, false); err != nil {
		return m, err
	}
	if m.SupersedesID != "" {
		if err = authorizeSupersededMemoryTx(ctx, tx, m, m.CreatedBy, admin); err != nil {
			return m, err
		}
	}
	err = scanProjectMemory(tx.QueryRow(ctx, `INSERT INTO governance_project_memories AS m(id,realm,project_id,space_id,task_id,run_id,artifact_id,source_sha256,author,node_id,title,text,created_by,supersedes_id,expires_at,request_key,request_hash,space_incarnation)
VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::uuid) RETURNING `+projectMemoryColumns, m.ID, m.Realm, m.ProjectID, m.SpaceID, m.TaskID, m.RunID, m.ArtifactID, m.SourceSHA256, m.Author, m.NodeID, m.Title, m.Text, m.CreatedBy, m.SupersedesID, m.ExpiresAt, m.RequestKey, requestHash, m.SpaceIncarnation), &m)
	if err != nil {
		return m, err
	}
	detail, _ := json.Marshal(map[string]any{"memory_id": m.ID, "run_id": m.RunID, "artifact_id": m.ArtifactID, "source_sha256": m.SourceSHA256, "space_id": m.SpaceID, "space_incarnation": m.SpaceIncarnation})
	if err = insertTaskAudit(ctx, tx, m.TaskID, "memory_candidate_created", m.CreatedBy, detail); err != nil {
		return m, err
	}
	return m, tx.Commit(ctx)
}

func (s *Store) TransitionProjectMemory(ctx context.Context, realm, project, id, actor, action, reason string, expected int64, admin bool) (domain.ProjectMemory, error) {
	var m domain.ProjectMemory
	if expected < 1 || (action != "publish" && action != "withdraw") || (action == "withdraw" && (strings.TrimSpace(reason) == "" || len(reason) > 2000)) {
		return m, ErrBadRequest
	}
	tx, err := s.beginOrganizationChange(ctx, realm)
	if err != nil {
		return m, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// Lock the source task first, matching result/artifact/review writers.
	var task string
	if err = tx.QueryRow(ctx, `SELECT task_id FROM governance_project_memories WHERE realm=$1 AND project_id=$2 AND id=$3`, realm, project, id).Scan(&task); errors.Is(err, pgx.ErrNoRows) {
		return m, ErrNotFound
	}
	if err != nil {
		return m, err
	}
	var locked string
	if err = tx.QueryRow(ctx, `SELECT id FROM governance_delegation_tasks WHERE realm=$1 AND id=$2 FOR UPDATE`, realm, task).Scan(&locked); err != nil {
		return m, err
	}
	if err = scanProjectMemory(tx.QueryRow(ctx, `SELECT `+projectMemoryColumns+` FROM governance_project_memories m WHERE realm=$1 AND project_id=$2 AND id=$3 FOR UPDATE`, realm, project, id), &m); err != nil {
		return m, err
	}
	if err = authorizeTaskActionTx(ctx, tx, realm, task, actor, "publish", admin); err != nil {
		return m, err
	}
	if m.Revision != expected {
		return m, fmt.Errorf("%w: memory revision changed", ErrConflict)
	}
	if err = requireMemorySpaceIncarnationTx(ctx, tx, m); err != nil {
		return m, err
	}
	if action == "publish" {
		if m.State != "candidate" || (m.ExpiresAt != nil && !m.ExpiresAt.After(time.Now())) {
			return m, fmt.Errorf("%w: only an unexpired candidate can be published", ErrConflict)
		}
		if err = memorySourceTx(ctx, tx, &m, true); err != nil {
			return m, err
		}
		if actor == m.Author || actor == strings.TrimPrefix(m.Author, "user:") {
			return m, fmt.Errorf("%w: source author cannot approve their own evidence as project memory", ErrForbidden)
		}
		if m.SupersedesID != "" {
			if err = authorizeSupersededMemoryTx(ctx, tx, m, actor, admin); err != nil {
				return m, err
			}
			var priorTask string
			err := tx.QueryRow(ctx, `UPDATE governance_project_memories SET state='superseded',revision=revision+1,updated_at=now() WHERE realm=$1 AND project_id=$2 AND space_id=$3 AND id=$4 AND state='published' RETURNING task_id`, realm, project, m.SpaceID, m.SupersedesID).Scan(&priorTask)
			if errors.Is(err, pgx.ErrNoRows) {
				return m, fmt.Errorf("%w: prior memory changed", ErrConflict)
			}
			if err != nil {
				return m, err
			}
			detail, _ := json.Marshal(map[string]any{"memory_id": m.SupersedesID, "replacement_id": m.ID, "replacement_task_id": m.TaskID})
			if err = insertTaskAudit(ctx, tx, priorTask, "memory_superseded", actor, detail); err != nil {
				return m, err
			}
		}
		err = scanProjectMemory(tx.QueryRow(ctx, `UPDATE governance_project_memories AS m SET state='published',reviewed_by=$4,published_at=now(),updated_at=now(),revision=revision+1 WHERE realm=$1 AND project_id=$2 AND id=$3 RETURNING `+projectMemoryColumns, realm, project, id, actor), &m)
	} else {
		if m.State == "withdrawn" || m.State == "superseded" {
			return m, fmt.Errorf("%w: memory already retired", ErrConflict)
		}
		err = scanProjectMemory(tx.QueryRow(ctx, `UPDATE governance_project_memories AS m SET state='withdrawn',withdrawn_by=$4,withdrawn_at=now(),withdraw_reason=$5,updated_at=now(),revision=revision+1 WHERE realm=$1 AND project_id=$2 AND id=$3 RETURNING `+projectMemoryColumns, realm, project, id, actor, strings.TrimSpace(reason)), &m)
	}
	if err != nil {
		return m, err
	}
	detail, _ := json.Marshal(map[string]any{"memory_id": m.ID, "revision": m.Revision, "source_sha256": m.SourceSHA256, "reason": reason})
	if err = insertTaskAudit(ctx, tx, m.TaskID, "memory_"+action, actor, detail); err != nil {
		return m, err
	}
	return m, tx.Commit(ctx)
}

func (s *Store) ProjectMemoriesPage(ctx context.Context, realm, user, project string, filter domain.ProjectMemoryFilter, cursor string, limit int) ([]domain.ProjectMemory, string, error) {
	after, scope, err := collaborationPageCursor([]any{"memories", realm, user, project, filter}, cursor)
	if err != nil {
		return nil, "", err
	}
	if limit < 1 || limit > 200 {
		return nil, "", ErrBadRequest
	}
	query := `SELECT ` + projectMemoryColumns + ` FROM governance_project_memories m WHERE m.realm=$1 AND m.project_id=$2 AND m.state=$3 AND (m.expires_at IS NULL OR m.expires_at>now()) AND ` + projectMemoryLiveSource
	args := []any{realm, project, filter.State}
	if filter.SpaceID != "" {
		args = append(args, filter.SpaceID)
		query += fmt.Sprintf(" AND m.space_id=$%d", len(args))
	}
	if filter.Query != "" {
		args = append(args, filter.Query)
		query += fmt.Sprintf(" AND position(lower($%d) in lower(m.title || ' ' || m.text))>0", len(args))
	}
	if cursor != "" {
		args = append(args, after.Created, after.ID)
		query += fmt.Sprintf(" AND (m.created_at,m.id)<($%d,$%d)", len(args)-1, len(args))
	}
	args = append(args, limit+1)
	query += fmt.Sprintf(" ORDER BY m.created_at DESC,m.id DESC LIMIT $%d", len(args))
	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	out := []domain.ProjectMemory{}
	for rows.Next() {
		var m domain.ProjectMemory
		if err = scanProjectMemory(rows, &m); err != nil {
			return nil, "", err
		}
		out = append(out, m)
	}
	if err = rows.Err(); err != nil {
		return nil, "", err
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
		last := out[len(out)-1]
		next = encodeCollaborationCursor(scope, last.CreatedAt, last.ID)
	}
	return out, next, nil
}
