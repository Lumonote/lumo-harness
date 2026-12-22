package domain

import (
	"slices"
	"strings"
	"testing"
)

func TestQuestionRejectsUnknownAndPrivilegedActions(t *testing.T) {
	op := QuestionCommand{RunID: "run", Attempt: 1, OperationID: "12345678-1234-1234-1234-123456789abc", Action: "ask", Text: strings.Repeat("中", 4000)}
	if !op.Valid() {
		t.Fatal("4000 code points should be accepted")
	}
	for _, alter := range []func(*QuestionCommand){
		func(c *QuestionCommand) { c.Text += "长" },
		func(c *QuestionCommand) { c.Text = "\n\t" },
		func(c *QuestionCommand) { c.Text = "ask\x00" },
		func(c *QuestionCommand) { c.Attempt = 0 },
		func(c *QuestionCommand) { c.OperationID = "" },
		func(c *QuestionCommand) { c.ExpectedRevision = 1 },
		func(c *QuestionCommand) { c.Action = "accept" },
		func(c *QuestionCommand) { c.TargetUserID = "\nuser" },
	} {
		cmd := op
		alter(&cmd)
		if cmd.Valid() {
			t.Fatal("invalid question accepted")
		}
	}
	op.ID, op.ExpectedRevision, op.Text = op.OperationID, 1, ""
	for _, action := range []string{"accept_plan", "approve", "retry", "transfer", "reassign", "offer", "unknown", "ask", "answer"} {
		op.Action = action
		if op.Valid() {
			t.Fatalf("unexpected action %s", action)
		}
	}
	op.Action = "claim"
	op.TargetUserID = "someone"
	if op.Valid() {
		t.Fatal("claim allowed redirect")
	}
}

func TestQuestionOwnerAndWorkerCapabilities(t *testing.T) {
	q := TaskQuestion{AskedBy: "employee", Answerer: "manager", OfferedTo: "peer", Status: "open"}
	if !slices.Equal(q.AvailableActions("employee", true), []string{"cancel"}) ||
		!slices.Equal(q.AvailableActions("manager", true), []string{"answer", "withdraw"}) ||
		!slices.Equal(q.AvailableActions("peer", false), []string{"accept", "decline"}) {
		t.Fatal("unexpected handover rights")
	}
	for state, action := range map[string]string{"answered": "claim", "claimed": "consume", "consumed": "resume"} {
		q.Status = state
		if len(q.AvailableActions("employee", false)) != 0 || len(q.AvailableActions("manager", true)) != 0 || !slices.Equal(q.AvailableActions("employee", true), []string{action}) {
			t.Fatal(state)
		}
	}
	for _, state := range []string{"cancelled", "stale", "resumed", "other"} {
		q.Status = state
		for _, actor := range []string{"employee", "manager", "peer"} {
			if len(q.AvailableActions(actor, true)) > 0 {
				t.Fatal(state, actor)
			}
		}
	}
}
