package domain

import "time"

// TaskCollaborator is an explicit user or department grant on a task. A
// department grant can include its active descendants; task access is resolved
// against the user's current primary department at read time.
type TaskCollaborator struct {
	SubjectType     string     `json:"subject_type"`
	SubjectID       string     `json:"subject_id"`
	Access          string     `json:"access"`
	IncludeChildren bool       `json:"include_children,omitempty"`
	CreatedBy       string     `json:"created_by,omitempty"`
	CreatedAt       time.Time  `json:"created_at,omitempty"`
	ExpiresAt       *time.Time `json:"expires_at,omitempty"`
	Source          string     `json:"source,omitempty"`
	Reason          string     `json:"reason,omitempty"`
	Actions         []string   `json:"actions"`
}

// TaskAuthoritySource explains current effective task grants without copying credentials.
type TaskAuthoritySource struct {
	TaskID      string     `json:"task_id"`
	SubjectType string     `json:"subject_type"`
	SubjectID   string     `json:"subject_id"`
	Access      string     `json:"access"`
	Actions     []string   `json:"actions"`
	Source      string     `json:"source"`
	Reason      string     `json:"reason"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	Inherited   bool       `json:"inherited"`
}

// TaskArtifact is durable metadata for one immutable run deliverable. The
// storage key is only used by the Lumo host to stream content from object
// storage and is never serialized to browser clients.
type TaskArtifact struct {
	ID          string     `json:"id"`
	Realm       string     `json:"realm"`
	TaskID      string     `json:"task_id"`
	RunID       string     `json:"run_id"`
	Name        string     `json:"name"`
	ContentType string     `json:"content_type"`
	SizeBytes   int64      `json:"size_bytes"`
	SHA256      string     `json:"sha256"`
	CreatedBy   string     `json:"created_by"`
	Status      string     `json:"status"`
	CreatedAt   time.Time  `json:"created_at"`
	ReadyAt     *time.Time `json:"ready_at,omitempty"`
	StorageKey  string     `json:"-"`
	CanWithdraw bool       `json:"can_withdraw"`
}

// TaskCollaboratorSet is one consistent snapshot of an explicit grant collection.
type TaskCollaboratorSet struct {
	Collaborators []TaskCollaborator `json:"collaborators"`
	Revision      int64              `json:"revision"`
}
