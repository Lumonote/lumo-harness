package domain

import (
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// These actions never grant tool permissions, approve a plan or modify a
// task's execution state. The owner of the question is only the answerer.
type TaskQuestion struct {
	ID             string    `json:"id"`
	TaskID         string    `json:"task_id"`
	TaskTitle      string    `json:"task_title"`
	ProjectID      string    `json:"project_id"`
	RunID          string    `json:"run_id"`
	Attempt        int       `json:"attempt"`
	WorkerID       string    `json:"worker_id"`
	ExecutorKind   string    `json:"executor_kind"`
	RuntimeSession string    `json:"-"`
	NodeID         string    `json:"node_id"`
	AskedBy        string    `json:"asked_by"`
	Answerer       string    `json:"answerer"`
	OfferedTo      string    `json:"offered_to,omitempty"`
	Prompt         string    `json:"prompt"`
	Answer         string    `json:"answer,omitempty"`
	Revision       int64     `json:"revision"`
	Status         string    `json:"status"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
	Reminder       bool      `json:"reminder"`
	Actions        []string  `json:"actions"`
}

type QuestionCommand struct {
	Realm            string `json:"realm"`
	User             string `json:"user"`
	OperationID      string `json:"operation_id"`
	Action           string `json:"action"`
	RunID            string `json:"run_id"`
	Attempt          int    `json:"attempt"`
	ID               string `json:"id,omitempty"`
	ExpectedRevision int64  `json:"expected_revision"`
	Text             string `json:"text,omitempty"`
	TargetUserID     string `json:"target_user_id,omitempty"`
}

type QuestionReceipt struct {
	ID          string `json:"id"`
	Revision    int64  `json:"revision"`
	Status      string `json:"status"`
	OperationID string `json:"operation_id"`
}

type QuestionPage struct {
	Realm      string         `json:"realm"`
	User       string         `json:"user"`
	Items      []TaskQuestion `json:"items"`
	NextCursor string         `json:"next_cursor"`
	RunID      string         `json:"run_id,omitempty"`
	Requester  string         `json:"requester_user_id,omitempty"`
	TaskTitle  string         `json:"task_title,omitempty"`
	Attempt    int            `json:"attempt,omitempty"`
	CanAsk     bool           `json:"can_ask"`
}

var questionIDPattern = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

func (c QuestionCommand) IsExecutionAction() bool {
	return c.Action == "ask" || c.Action == "cancel" || c.Action == "claim" || c.Action == "consume" || c.Action == "resume"
}

func (c QuestionCommand) Valid() bool {
	if !questionIDPattern.MatchString(c.OperationID) || c.Attempt < 1 || c.RunID == "" || len(c.RunID) > 160 || strings.ContainsAny(c.RunID, "\x00\r\n") {
		return false
	}
	if c.Action == "ask" {
		if c.ID != "" || c.ExpectedRevision != 0 {
			return false
		}
	} else if c.ExpectedRevision < 1 || !questionIDPattern.MatchString(c.ID) {
		return false
	}
	if c.Action == "ask" || c.Action == "answer" {
		if strings.TrimSpace(c.Text) == "" || !utf8.ValidString(c.Text) || strings.ContainsRune(c.Text, 0) || utf8.RuneCountInString(c.Text) > 4000 {
			return false
		}
	} else if c.Text != "" {
		return false
	}
	if c.TargetUserID != "" && (len(c.TargetUserID) > 160 || strings.TrimSpace(c.TargetUserID) != c.TargetUserID || strings.ContainsAny(c.TargetUserID, "\x00\r\n\t")) {
		return false
	}
	switch c.Action {
	case "ask":
		return true
	case "offer":
		return c.TargetUserID != ""
	case "answer", "accept", "decline", "withdraw", "claim", "consume", "resume", "cancel", "revoke":
		return c.TargetUserID == ""
	default:
		return false
	}
}

// A successful handover atomically removes the previous owner's write rights.
// Until acceptance, only the existing owner can answer or withdraw the offer.
func (q TaskQuestion) AvailableActions(actor string, execution bool) []string {
	if q.ExecutorKind == "runtime" && actor != "" && actor == q.Answerer {
		switch q.Status {
		case "open":
			if q.OfferedTo != "" {
				return []string{"answer", "withdraw", "revoke"}
			}
			return []string{"answer", "offer", "revoke"}
		case "answered", "claimed":
			return []string{"revoke"}
		}
	}
	if actor != "" && q.Status == "open" {
		if actor == q.Answerer {
			if q.OfferedTo != "" {
				return []string{"answer", "withdraw"}
			}
			return []string{"answer", "offer"}
		}
		if actor == q.OfferedTo {
			return []string{"accept", "decline"}
		}
	}
	if execution && actor == q.AskedBy && q.ExecutorKind != "runtime" {
		switch q.Status {
		case "open":
			return []string{"cancel"}
		case "answered":
			return []string{"claim"}
		case "claimed":
			return []string{"consume"}
		case "consumed":
			return []string{"resume"}
		}
	}
	return []string{}
}
