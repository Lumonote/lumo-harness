package domain

import (
	"encoding/hex"
	"strings"
	"unicode/utf8"
)

// Clarified text has an additional human input and can never produce a
// closed-output manifest or evidence for an independent review.
const ClarifiedTextProfile = "platform-clarified-text-v1"

type RuntimeQuestionCommand struct {
	TaskID           string `json:"task_id"`
	RunID            string `json:"run_id"`
	Attempt          int    `json:"attempt"`
	WorkerID         string `json:"worker_id"`
	NodeID           string `json:"node_id"`
	SessionRef       string `json:"session_ref"`
	InstanceID       string `json:"instance_id"`
	QuestionToken    string `json:"question_token"`
	Action           string `json:"action"`
	OperationID      string `json:"operation_id"`
	ID               string `json:"id,omitempty"`
	ExpectedRevision int64  `json:"expected_revision,omitempty"`
	Text             string `json:"text,omitempty"`
	ClaimID          string `json:"claim_id,omitempty"`
	AnswerSHA256     string `json:"answer_sha256,omitempty"`
}

func (c RuntimeQuestionCommand) Valid() bool {
	for _, v := range []string{c.TaskID, c.RunID, c.NodeID, c.WorkerID, c.SessionRef, c.InstanceID} {
		if v == "" || len(v) > 512 || strings.TrimSpace(v) != v || strings.ContainsAny(v, "\x00\t\r\n") {
			return false
		}
	}
	if !strings.HasPrefix(c.WorkerID, "agent:") || c.Attempt < 1 || !questionIDPattern.MatchString(c.OperationID) || !questionIDPattern.MatchString(c.QuestionToken) {
		return false
	}
	if c.Action == "ask" {
		return c.ID == "" && c.ExpectedRevision == 0 && c.ClaimID == "" && c.AnswerSHA256 == "" && c.Text != "" && utf8.RuneCountInString(c.Text) <= 4000 &&
			utf8.ValidString(c.Text) && !strings.ContainsAny(c.Text, "\x00\r\n") && strings.TrimSpace(c.Text) == c.Text
	}
	if !questionIDPattern.MatchString(c.ID) || c.Text != "" || (c.Action != "poll" && c.ExpectedRevision < 1) {
		return false
	}
	if c.Action != "consume" && c.AnswerSHA256 != "" {
		return false
	}
	switch c.Action {
	case "poll":
		return c.ExpectedRevision == 0 && c.ClaimID == ""
	case "claim", "cancel":
		return c.ClaimID == ""
	case "consume":
		_, err := hex.DecodeString(c.AnswerSHA256)
		return questionIDPattern.MatchString(c.ClaimID) && len(c.AnswerSHA256) == 64 && strings.ToLower(c.AnswerSHA256) == c.AnswerSHA256 && err == nil
	case "resume":
		return questionIDPattern.MatchString(c.ClaimID)
	}
	return false
}

type RuntimeQuestionReceipt struct {
	QuestionReceipt
	Answer string `json:"answer,omitempty"`
}
