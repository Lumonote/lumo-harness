package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

// Continue from a real project dispatch so the plan revision, progress head,
// task authority, reservation and scheduling rows all come from production code.
func verifyRecoveryRace(t *testing.T, st *store.Store, h http.Handler, id string) {
	t.Helper()
	ctx := context.Background()
	path := "/v1/projects/p1/plans"
	read := func() (int, domain.PlanBinding) {
		w := collaborationRequest(h, "GET", path+"?id="+id, "u1", "")
		var page struct{ Plans []domain.ProjectPlan }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil || len(page.Plans) != 1 {
			t.Fatal(w.Code, w.Body)
		}
		p := page.Plans[0]
		return p.Revision, p.Bindings["A"]
	}
	rev, first := read()
	if first.Run == "" || first.Attempt != 1 {
		t.Fatal(first)
	}
	fail := func(run, node string) {
		if err := st.RecordRunPlacement(ctx, "r1", run, "ASSIGNED", node); err != nil {
			t.Fatal(err)
		}
		if _, err := st.RecordTaskResult(ctx, "r1", domain.TaskResult{TaskID: first.Task, RunID: run, State: "FAILED", NodeID: node, Summary: "interrupted", SessionRef: "s-" + run}, "runtime"); err != nil {
			t.Fatal(err)
		}
	}
	fail(first.Run, "west")
	_, first = read()
	expected := store.PlanRecovery{Realm: "r1", User: "u1", Plan: id, Project: "p1", Revision: rev, Run: first.Run, Attempt: 1, State: "FAILED", Worker: first.Worker, Node: "west", AvoidNode: true}
	encode := func(body any) string {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	preview := encode(domain.PlanChange{Action: "recovery_preview", ExpectedRealm: "r1", ExpectedUser: "u1", TaskID: first.Task, RunID: first.Run, Expected: rev, ID: id})
	if w := collaborationRequest(h, "POST", path, "u1", preview); w.Code != 200 || strings.Contains(w.Body.String(), `"worker_id":"user:worker"`) || strings.Contains(w.Body.String(), "external-") {
		t.Fatal(w.Code, w.Body)
	}
	base := "/v1/delegations/" + first.Task
	post := func(e store.PlanRecovery) string { return encode(retryDelegationRequest{Expected: &e, Reason: "switch node"}) }
	for _, edit := range []func(*store.PlanRecovery){
		func(e *store.PlanRecovery) { e.Revision++ }, func(e *store.PlanRecovery) { e.Plan = "other" },
		func(e *store.PlanRecovery) { e.User = "worker" }, func(e *store.PlanRecovery) { e.Node = "other" },
	} {
		e := expected
		edit(&e)
		if w := collaborationRequest(h, "POST", base+"/retry", "u1", post(e)); w.Code != 409 {
			t.Fatal(e, w.Code, w.Body)
		}
	}
	if w := collaborationRequest(h, "POST", base+"/retry", "u1", `{"reason":"unversioned"}`); w.Code != 409 {
		t.Fatal("unversioned recovery", w.Code, w.Body)
	}
	body := post(expected)
	codes := make(chan int, 2)
	for range 2 {
		go func() { codes <- collaborationRequest(h, "POST", base+"/retry", "u1", body).Code }()
	}
	a, b := <-codes, <-codes
	if !(a == 201 && b == 409 || a == 409 && b == 201) {
		t.Fatal("concurrent recovery", a, b)
	}
	_, second := read()
	if second.Attempt != 2 || second.Run == first.Run || second.Task != first.Task || second.State != "QUEUED" {
		t.Fatal(second)
	}
	pending, err := st.PendingRunSchedules(ctx)
	if err != nil || len(pending) != 1 || pending[0].RunID != second.Run || pending[0].AvoidNodeID != "west" {
		t.Fatal(pending, err)
	}
	if _, err := st.RecordTaskResult(ctx, "r1", domain.TaskResult{TaskID: first.Task, RunID: first.Run, State: "COMPLETED", NodeID: "west", SessionRef: "s-" + first.Run, Summary: "late"}, "runtime"); !errors.Is(err, store.ErrConflict) {
		t.Fatal("old receipt changed current run", err)
	}
	fail(second.Run, "east")
	// Both attempts have failed. Checking only task.state would now create attempt 3.
	for _, stale := range []string{body, `{"reason":"stale console","expected_scheduler_task_id":"` + first.Run + `"}`} {
		if w := collaborationRequest(h, "POST", base+"/retry", "u1", stale); w.Code != 409 {
			t.Fatal(w.Code, w.Body)
		}
	}
	if w := collaborationRequest(h, "POST", path, "u1", preview); w.Code != 409 {
		t.Fatal("stale preview", w.Code, w.Body)
	}
	if runs, err := st.ListTaskRuns(ctx, "r1", first.Task); err != nil || len(runs) != 2 {
		t.Fatal(runs, err)
	}
	if items, err := st.PendingRunSchedules(ctx); err != nil || len(items) != 0 {
		t.Fatal(items, err)
	}
	audit := collaborationRequest(h, "GET", "/v1/tasks/"+first.Task+"/audit", "u1", "")
	if audit.Code != 200 || strings.Count(audit.Body.String(), `"retry_requested"`) != 1 || !strings.Contains(audit.Body.String(), `"avoid_node_id":"west"`) || !strings.Contains(audit.Body.String(), `"from_run_id":"`+first.Run+`"`) {
		t.Fatal(audit.Code, audit.Body)
	}
}
