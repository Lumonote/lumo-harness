package store

import (
	"context"
	"time"

	"github.com/lumo-harness/platform/collaborator/internal/domain"
)

// This projection must not contain command, result, token or session data.
// A terminal inconsistency is a historical finding, never a correction.
type CommandAttention struct {
	ID                     string     `json:"id"`
	ThreadID               string     `json:"thread_id"`
	ProjectID              string     `json:"project_id"`
	TaskID                 string     `json:"task_id"`
	NodeID                 string     `json:"node_id"`
	Attempt                int        `json:"attempt"`
	State                  string     `json:"state"`
	Reason                 string     `json:"reason"`
	CreatedAt              time.Time  `json:"created_at"`
	ClaimedAt              *time.Time `json:"claimed_at,omitempty"`
	AuthorizationExpiresAt *time.Time `json:"authorization_expires_at,omitempty"`
	WakeDeadline           *time.Time `json:"wake_deadline,omitempty"`
	RoundState             string     `json:"round_state,omitempty"`
	LastProgressAt         time.Time  `json:"last_progress_at"`
	ReviewAt               *time.Time `json:"review_at,omitempty"`
	ReconcileAvailable     bool       `json:"reconcile_available"`
	HasSuccessor           bool       `json:"has_successor"`
}

type CommandAttentionPage struct {
	Items      []CommandAttention `json:"items"`
	NextCursor string             `json:"next_cursor,omitempty"`
}

// Join a round only by the full identity of its intended consumer. An
// inconsistent row belonging to someone else cannot supply even its status.
// The BFF may filter out a row after checking task-level permissions. Never
// send its raw command ID as a cursor. Every page rechecks the full scope.
const attentionCursor = `encode(sha256(convert_to(jsonb_build_array($1::text,$2::text,$3::text,id)::text,'UTF8')),'hex')`
const attentionQuery = `WITH observations AS (
 SELECT c.id,c.thread_id,t.project_id,c.task_id,c.node_id,c.attempt,c.state,c.created_at,c.claimed_at,
 c.authorization_expires_at,c.wake_deadline,r.state AS round_state,
 greatest(c.created_at,c.claimed_at,c.finished_at,r.created_at,r.finished_at) AS progress,
 CASE
   WHEN t.task_id<>c.task_id OR t.coordinator_session_ref<>c.coordinator_session_ref OR t.node_id<>c.node_id
     THEN 'identity_mismatch'
   WHEN c.state IN ('waiting','pending') THEN 'waiting_authorization'
   WHEN r.run_id IS NULL AND EXISTS(
     SELECT 1 FROM thread_rounds x WHERE x.realm=c.realm AND x.thread_id=c.thread_id AND x.attempt=c.attempt
   ) THEN 'identity_mismatch'
   WHEN r.run_id IS NULL AND c.state<>'claimed' THEN 'missing_round'
   WHEN r.cleanup_pending THEN 'cleanup_pending'
   WHEN c.state IN ('failed','completed') THEN
      CASE WHEN r.run_id<>c.run_id OR r.state='running' OR c.summary<>r.summary OR
         c.state<>CASE WHEN r.state='completed' THEN 'completed' ELSE 'failed' END THEN 'terminal_conflict' END
   WHEN r.finished_at IS NOT NULL AND r.state IN ('completed','failed','cancelled') THEN 'projection_pending'
   WHEN greatest(c.created_at,c.claimed_at,r.created_at) <= statement_timestamp()-interval '5 minutes'
      THEN CASE WHEN r.run_id IS NULL THEN 'claim_unconfirmed' ELSE 'round_running' END
 END AS reason
 FROM thread_commands c
 JOIN threads t ON t.id=c.thread_id AND t.realm=c.realm
 LEFT JOIN thread_rounds r ON r.realm=c.realm AND r.thread_id=c.thread_id AND r.attempt=c.attempt
 AND r.run_id=c.id AND r.node_id=c.node_id AND r.coordinator_session_ref=c.coordinator_session_ref
 AND r.owner_user_id=c.owner_user_id AND r.task_id=c.task_id
 WHERE c.realm=$1 AND c.owner_user_id=$2 AND t.project_id=$3
 AND c.id>CASE WHEN $4='' THEN '' ELSE (
   SELECT id FROM thread_commands WHERE realm=$1 AND owner_user_id=$2 AND ` + attentionCursor + `=$4
 ) END
 AND (c.state IN ('claimed','failed','completed')
  OR (c.state IN ('waiting','pending') AND (c.authorization_blocked OR c.authorization_expires_at<=statement_timestamp())
    AND (c.state='pending' OR c.wake_deadline>statement_timestamp())))
)
SELECT id,thread_id,project_id,task_id,node_id,attempt,state,reason,created_at,claimed_at,authorization_expires_at,wake_deadline,
 coalesce(round_state,''),progress,
 CASE WHEN state='claimed' THEN progress+interval '5 minutes' END,
 EXISTS(SELECT 1 FROM threads t WHERE t.realm=$1 AND t.replaces=o.thread_id)
 OR EXISTS(SELECT 1 FROM thread_commands n WHERE n.realm=$1 AND n.thread_id=o.thread_id AND n.attempt>o.attempt)
 OR EXISTS(SELECT 1 FROM thread_rounds n WHERE n.realm=$1 AND n.thread_id=o.thread_id AND n.attempt>o.attempt),
 ` + attentionCursor + `
 FROM observations o WHERE reason IS NOT NULL ORDER BY id LIMIT 51`

func (s *Store) ThreadCommandAttention(ctx context.Context, realm, owner, project, after string) (CommandAttentionPage, error) {
	page := CommandAttentionPage{Items: []CommandAttention{}}
	if validateRoundRef("project_id", project) != nil || (after != "" && !threadRoundHash.MatchString(after)) {
		return page, domain.ErrInvalidThread
	}
	rows, err := s.pg.Query(ctx, attentionQuery, realm, owner, project, after)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	var cursor string
	for rows.Next() {
		if len(page.Items) == 50 {
			page.NextCursor = cursor
			break
		}
		var a CommandAttention
		if err := rows.Scan(&a.ID, &a.ThreadID, &a.ProjectID, &a.TaskID, &a.NodeID, &a.Attempt, &a.State, &a.Reason, &a.CreatedAt, &a.ClaimedAt,
			&a.AuthorizationExpiresAt, &a.WakeDeadline, &a.RoundState, &a.LastProgressAt, &a.ReviewAt, &a.HasSuccessor, &cursor); err != nil {
			return CommandAttentionPage{}, err
		}
		a.ReconcileAvailable = a.Reason == "projection_pending"
		page.Items = append(page.Items, a)
	}
	return page, rows.Err()
}
