package server

import (
	"encoding/json"
	"testing"

	"github.com/lumo-harness/platform/flows/internal/store"
)

func TestFlowInboxProjectsOnlyAssignedLatestNodes(t *testing.T) {
	candidate := store.FlowInboxRun{ID: 42, FlowID: "flow", FlowName: "Weekly report", ProjectID: "project"}
	run := store.RunExecution{Executor: "author", Definition: json.RawMessage(`{"nodes":[{"id":"review","operator":"human.approval","config":{"title":"Review report","approverUsers":["reviewer","author"]}},{"id":"input","operator":"human.input","config":{"approverUsers":["reviewer"]}},{"id":"write","operator":"connector.invoke"},{"id":"completed","operator":"human.approval","config":{"approverUsers":["reviewer"]}}],"edges":[]}`)}
	run.ID, run.Generation, run.Status = 42, 3, "waiting"
	run.Nodes = []store.ManualNodeAttempt{{NodeID: "review", Attempt: 1, Status: "failed"}, {NodeID: "review", Attempt: 2, Status: "waiting"}, {NodeID: "input", Attempt: 1, Status: "waiting"}, {NodeID: "write", Attempt: 1, Status: "unknown"}, {NodeID: "completed", Attempt: 1, Status: "waiting"}, {NodeID: "completed", Attempt: 2, Status: "succeeded"}}
	items, err := flowInboxEntries(candidate, run, "reviewer")
	if err != nil || len(items) != 2 || items[0].Category != "approval" || items[0].Attempt != 2 || items[1].Category != "input" {
		t.Fatalf("reviewer items: %+v %v", items, err)
	}
	revision := items[0].Revision
	run.Generation++
	refreshed, err := flowInboxEntries(candidate, run, "reviewer")
	if err != nil || refreshed[0].Revision == revision {
		t.Fatalf("revision not changed: %+v %v", refreshed, err)
	}
	own, err := flowInboxEntries(candidate, run, "author")
	if err != nil || len(own) != 1 || own[0].Category != "effect" || own[0].NodeID != "write" {
		t.Fatalf("executor must not self approve: %+v %v", own, err)
	}
	other, err := flowInboxEntries(candidate, run, "other")
	if err != nil || len(other) != 0 {
		t.Fatalf("unassigned items leaked: %+v %v", other, err)
	}
	run.Status = "succeeded"
	closed, err := flowInboxEntries(candidate, run, "reviewer")
	if err != nil || len(closed) != 0 {
		t.Fatalf("closed run still actionable: %+v %v", closed, err)
	}
}

func TestFlowInboxShowsExecutorRecoveryWithoutOfferingSelfApproval(t *testing.T) {
	run := store.RunExecution{Executor: "author", Definition: json.RawMessage(`{"nodes":[{"id":"write","operator":"connector.invoke"},{"id":"read","operator":"knowledge.query"}],"edges":[]}`)}
	run.ID, run.Status = 1, "waiting"
	run.Nodes = []store.ManualNodeAttempt{{NodeID: "write", Attempt: 2, Status: "waiting", RenewableApproval: true, RecoveryReason: "approval_expired"}, {NodeID: "read", Attempt: 1, Status: "failed"}}
	items, err := flowInboxEntries(store.FlowInboxRun{FlowID: "flow"}, run, "author")
	if err != nil || len(items) != 2 || items[0].Category != "recovery" || items[1].Category != "recovery" {
		t.Fatalf("recovery missing: %+v %v", items, err)
	}
	items, err = flowInboxEntries(store.FlowInboxRun{FlowID: "flow"}, run, "reviewer")
	if err != nil || len(items) != 0 {
		t.Fatalf("executor recovery leaked: %+v %v", items, err)
	}
}
