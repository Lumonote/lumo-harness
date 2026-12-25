package domain

import "time"

// A conversation link is a durable reference, never a grant to the task or to
// the conversation. Personal links are private unless explicitly shared.
type CollaborationLink struct {
	ID               string    `json:"id"`
	Realm            string    `json:"realm"`
	CreatedBy        string    `json:"created_by"`
	ConversationKind string    `json:"conversation_kind"`
	ConversationID   string    `json:"conversation_id"`
	RoleID           string    `json:"role_id"`
	TaskID           string    `json:"task_id"`
	ProjectID        string    `json:"project_id"`
	Visibility       string    `json:"visibility"`
	Title            string    `json:"title"`
	CreatedAt        time.Time `json:"created_at"`
}

type CollaborationLinkFilter struct {
	ConversationKind string
	ConversationID   string
	RoleID           *string
	ProjectID        string
}

// ProjectMemory keeps the reviewed assertion and immutable evidence identity
// together. It does not grant access to the source, project or knowledge Space.
type ProjectMemory struct {
	RequestKey       string     `json:"-"`
	SpaceIncarnation string     `json:"-"` // Server-owned identity; never inferred for legacy records.
	ID               string     `json:"id"`
	Realm            string     `json:"realm"`
	ProjectID        string     `json:"project_id"`
	SpaceID          string     `json:"space_id"`
	TaskID           string     `json:"task_id"`
	RunID            string     `json:"run_id"`
	ArtifactID       string     `json:"artifact_id,omitempty"`
	SourceSHA256     string     `json:"source_sha256"`
	Author           string     `json:"author"`
	NodeID           string     `json:"node_id,omitempty"`
	Title            string     `json:"title"`
	Text             string     `json:"text"`
	State            string     `json:"state"`
	Revision         int64      `json:"revision"`
	CreatedBy        string     `json:"created_by"`
	ReviewedBy       string     `json:"reviewed_by,omitempty"`
	SupersedesID     string     `json:"supersedes_id,omitempty"`
	ExpiresAt        *time.Time `json:"expires_at,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
	UpdatedAt        time.Time  `json:"updated_at"`
	PublishedAt      *time.Time `json:"published_at,omitempty"`
	WithdrawnAt      *time.Time `json:"withdrawn_at,omitempty"`
	WithdrawnBy      string     `json:"withdrawn_by,omitempty"`
	WithdrawReason   string     `json:"withdraw_reason,omitempty"`
}

type ProjectMemoryFilter struct {
	State   string
	SpaceID string
	Query   string
}
