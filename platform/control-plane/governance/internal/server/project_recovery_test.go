package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

// Continue from a real project dispatch so the plan revision, progress head,
// task authority, reservation and scheduling rows all come from production code.
func verifyRecoveryRace(t *testing.T, st *store.Store, h http.Handler, pool *pgxpool.Pool, id string) {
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
		items, err := st.ClaimRunSchedules(ctx, 1)
		if err != nil || len(items) != 1 || items[0].RunID != run {
			t.Fatal("initial run not claimable", err)
		}
		if err := st.RecordRunPlacement(ctx, items[0], "ASSIGNED", node); err != nil {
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
	post := func(e store.PlanRecovery) string {
		return encode(retryDelegationRequest{Expected: &e, Reason: "switch node"})
	}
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
	// Resource conflicts must be actionable and leave the original attempt
	// usable when the constraint has cleared.
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	conflict := func(code string) {
		t.Helper()
		w := collaborationRequest(h, "POST", base+"/retry", "u1", body)
		var response struct{ Error string }
		if w.Code != 409 || json.Unmarshal(w.Body.Bytes(), &response) != nil || response.Error != code {
			t.Fatal(code, w.Code, w.Body)
		}
	}
	exec(`CREATE TABLE budget_trees(kind text,id text,budget int,overdraft int);
	  INSERT INTO budget_trees VALUES('project','p1',-1,0)`)
	conflict("recovery_budget")
	exec(`UPDATE budget_trees SET budget=0; DELETE FROM project_members WHERE project_id='p1' AND user_id='worker'`)
	conflict("recovery_member")
	exec(`INSERT INTO project_members VALUES('p1','worker','editor')`)
	exec(`INSERT INTO governance_plan_reservations
	  SELECT 'r1','user:u2',$1,'reserved-'||i,$2,'hold-'||i,now()+interval '1 minute' FROM generate_series(1,2) i`, id, rev)
	conflict("recovery_capacity")
	exec(`DELETE FROM governance_plan_reservations WHERE plan_id=$1`, id)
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
	pending, err := st.ClaimRunSchedules(ctx, 4)
	if err != nil || len(pending) != 1 || pending[0].RunID != second.Run || pending[0].AvoidNodeID != "west" {
		t.Fatal(pending, err)
	}
	if _, err := st.RecordTaskResult(ctx, "r1", domain.TaskResult{TaskID: first.Task, RunID: first.Run, State: "COMPLETED", NodeID: "west", SessionRef: "s-" + first.Run, Summary: "late"}, "runtime"); !errors.Is(err, store.ErrConflict) {
		t.Fatal("old receipt changed current run", err)
	}
	verifyLostPlanRun(t, st, pool, second, pending[0])
	_, lost := read()
	if lost.Run != second.Run || lost.Node != "east" || lost.State != "FAILED" || lost.FailureKind != "node_lost" || lost.Scheduling != "" {
		t.Fatal("lost placement not reflected in plan", lost)
	}
	feed := collaborationRequest(h, "GET", path+"?events=1&id="+id, "u1", "")
	if feed.Code != 200 || strings.Count(feed.Body.String(), `"kind":"scheduler_failed"`) != 1 || strings.Contains(feed.Body.String(), "private diagnostic") {
		t.Fatal("missing or unsafe scheduler event", feed.Code, feed.Body)
	}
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
	if items, err := st.ClaimRunSchedules(ctx, 4); err != nil || len(items) != 0 {
		t.Fatal(items, err)
	}
	audit := collaborationRequest(h, "GET", "/v1/tasks/"+first.Task+"/audit", "u1", "")
	if audit.Code != 200 || strings.Count(audit.Body.String(), `"retry_requested"`) != 1 || !strings.Contains(audit.Body.String(), `"avoid_node_id":"west"`) || !strings.Contains(audit.Body.String(), `"from_run_id":"`+first.Run+`"`) {
		t.Fatal(audit.Code, audit.Body)
	}
}

// Attempt 2 has failed on east. Recheck the selected replacement after a
// membership change, then finish its new attempt without accepting the work.
func verifyPlanReassignment(t *testing.T, s *Server, h http.Handler, pool *pgxpool.Pool, id string) {
	t.Helper()
	ctx := context.Background()
	exec := func(sql string) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	const addMember = `INSERT INTO project_members VALUES('p1','u2','editor')`
	exec(addMember)
	exec(`INSERT INTO governance_user_tags(realm,user_id,tag) VALUES ('r1','u2','report'),('r1','u2','review'),('r1','u1','report') ON CONFLICT DO NOTHING`)
	read := func() *domain.ProjectPlan {
		t.Helper()
		w := collaborationRequest(h, "GET", "/v1/projects/p1/plans?id="+id, "u1", "")
		var page struct{ Plans []*domain.ProjectPlan }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil || len(page.Plans) != 1 || strings.Contains(w.Body.String(), "private-scheduler-error") {
			t.Fatal("plan projection", w.Code, w.Body)
		}
		return page.Plans[0]
	}
	p := read()
	from := p.Bindings["A"]
	preview, err := json.Marshal(domain.PlanChange{Action: "recovery_preview", ExpectedRealm: "r1", ExpectedUser: "u1",
		ID: id, Expected: p.Revision, TaskID: from.Task, RunID: from.Run})
	if err != nil {
		t.Fatal(err)
	}
	w := collaborationRequest(h, "POST", "/v1/projects/p1/plans", "u1", string(preview))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"worker_id":"user:u2"`) ||
		strings.Contains(w.Body.String(), `"worker_id":"user:worker"`) || strings.Contains(w.Body.String(), `"worker_id":"user:u1"`) {
		t.Fatal("replacement preview", w.Code, w.Body)
	}
	expected := store.PlanRecovery{Realm: "r1", User: "u1", Project: "p1", Plan: id, Revision: p.Revision,
		Worker: from.Worker, State: from.State, Run: from.Run, Attempt: from.Attempt, Node: from.Node, AvoidNode: true}
	assign := func(worker string, want int) domain.TaskRun {
		t.Helper()
		body, err := json.Marshal(map[string]any{"expected": expected, "assignee_worker_id": worker, "reason": "handoff"})
		if err != nil {
			t.Fatal(err)
		}
		w := collaborationRequest(h, "POST", "/v1/delegations/"+from.Task+"/reassign", "u1", string(body))
		if w.Code != want {
			t.Fatalf("reassign %s: got %d, want %d: %s", worker, w.Code, want, w.Body)
		}
		var receipt struct {
			Task domain.DelegatedTask
			Run  domain.TaskRun
		}
		if want == 201 && (json.Unmarshal(w.Body.Bytes(), &receipt) != nil || receipt.Task.ID != from.Task ||
			receipt.Task.AssigneeUserID != "u2" || receipt.Task.AssigneeWorkerID != worker || receipt.Task.SchedulerTaskID != receipt.Run.ID ||
			receipt.Run.TaskID != from.Task || receipt.Run.WorkerID != worker || receipt.Run.Attempt != 3 || receipt.Run.State != "QUEUED") {
			t.Fatal("reassignment receipt", w.Body)
		}
		return receipt.Run
	}
	assign(from.Worker, 422)
	assign("user:u1", 422)
	exec(`DELETE FROM project_members WHERE project_id='p1' AND user_id='u2'`)
	assign("user:u2", 422)
	exec(addMember)
	next := assign("user:u2", 201)
	assign("user:u2", 409)
	runs, err := s.store.ListTaskRuns(ctx, "r1", from.Task)
	if err != nil || len(runs) != 3 || runs[0].AssignedNodeID != "west" || runs[1].AssignedNodeID != "east" ||
		runs[0].WorkerID != from.Worker || runs[1].WorkerID != from.Worker || runs[1].ID != from.Run || runs[2].ID != next.ID {
		t.Fatal("attempt history", runs, err)
	}
	pending, err := s.store.ClaimRunSchedules(ctx, 4)
	if err != nil || len(pending) != 1 || pending[0].RunID != next.ID || pending[0].AvoidNodeID != "east" {
		t.Fatal("replacement scheduling", pending, err)
	}
	checkScheduling := func(want string, attempts int, delivering, retrying bool) {
		t.Helper()
		b := read().Bindings["A"]
		if b.Run != next.ID || b.State != "QUEUED" || b.Scheduling != want || b.DeliveryAttempts != attempts || b.QueuedSince == nil || b.Delivering != delivering || (b.RetryAt != nil) != retrying || b.AvoidNode != "east" || b.Node != "" {
			t.Fatalf("expected %s for the replacement run, got %+v", want, b)
		}
	}
	checkScheduling("pending", 1, true, false)
	if err := s.store.DeferRunSchedule(ctx, pending[0], "private-scheduler-error"); err != nil {
		t.Fatal(err)
	}
	checkScheduling("deferred", 1, false, true)
	exec(`UPDATE governance_task_scheduling SET next_attempt_at=now() WHERE delivered_at IS NULL`)
	retry, err := s.store.ClaimRunSchedules(ctx, 4)
	if err != nil || len(retry) != 1 || retry[0].RunID != next.ID {
		t.Fatal("retry not claimable", err)
	}
	checkScheduling("deferred", 2, true, false)
	if err := s.store.RecordRunPlacement(ctx, retry[0], "QUEUED", ""); err != nil {
		t.Fatal(err)
	}
	checkScheduling("queued", 2, false, false)
	var count int
	var correct bool
	err = pool.QueryRow(ctx, `SELECT count(*),bool_and(actor='u1' AND detail->>'from_run_id'=$2 AND detail->>'run_id'=$3
 AND detail->>'from_worker_id'='user:worker' AND detail->>'to_worker_id'='user:u2'
 AND detail->>'reason'='handoff' AND detail->>'avoid_node_id'='east' AND detail->>'plan_id'=$4)
 FROM governance_task_audit WHERE task_id=$1 AND event='reassigned'`, from.Task, from.Run, next.ID, id).Scan(&count, &correct)
	if err != nil || count != 1 || !correct {
		t.Fatal("reassignment audit", count, correct, err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO scheduler_tasks VALUES($1,'r1','p1',$2,1,'north','PLACED')`, next.ID, next.WorkerID); err != nil {
		t.Fatal(err)
	}
	if n, err := s.store.ReconcilePlanRuns(ctx); err != nil || n != 1 {
		t.Fatal("late scheduler assignment", n, err)
	}
	if b := read().Bindings["A"]; b.Scheduling != "" || b.State != "ASSIGNED" || b.Node != "north" {
		t.Fatal("still waiting after placement", b)
	}
	if _, err := s.store.RecordTaskResult(ctx, "r1", domain.TaskResult{TaskID: from.Task, RunID: next.ID, State: "COMPLETED", NodeID: "north", Summary: "report", SessionRef: "s-" + next.ID}, "runtime"); err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE governance_project_plans SET check_at=now()`)
	plans, err := s.store.PendingPlans(ctx)
	if err != nil || len(plans) != 1 || len(domain.ReadyPlanQueue(plans)) != 0 {
		t.Fatal("unaccepted dependency ready for dispatch", plans, err)
	}
	s.advancePlans(ctx, plans)
	after := read()
	a := after.Bindings["A"]
	if after.Revision != p.Revision || after.Spec.Nodes[0].Due != "2026-12-24" || a.Task != from.Task || a.Run != next.ID || a.Worker != "user:u2" || a.Node != "north" ||
		a.State != "COMPLETED" || a.Business != "VERIFYING" || after.Bindings["B"].Task != "" {
		t.Fatal("unexpected plan after handoff", after)
	}
}

// Scheduler attempt one of business attempt two. Simulate the two committed
// Scheduler decisions independently of the Governance background loop.
func verifyLostPlanRun(t *testing.T, st *store.Store, pool *pgxpool.Pool, b domain.PlanBinding, claim store.PendingRun) {
	t.Helper()
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	check := func(want int64) {
		t.Helper()
		if n, err := st.ReconcilePlanRuns(ctx); err != nil || n != want {
			t.Fatalf("projected %d runs, want %d: %v", n, want, err)
		}
	}
	check(0) // scheduler not initialized
	exec(`CREATE TABLE scheduler_tasks(task_id TEXT PRIMARY KEY,realm TEXT,project_id TEXT,worker_id TEXT,attempt INT,node_id TEXT,state TEXT);
	 CREATE TABLE scheduler_dead_letters(task_id TEXT,realm TEXT,attempt INT,node_id TEXT,reason TEXT,PRIMARY KEY(task_id,attempt))`)
	if err := st.RecordRunPlacement(ctx, claim, "QUEUED", ""); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO scheduler_tasks VALUES($1,'r1','p1',$2,1,'east','PLACED')`, b.Run, b.Worker)
	check(1)
	run, err := st.GetTaskRun(ctx, "r1", b.Run)
	if err != nil || run.State != "ASSIGNED" || run.AssignedNodeID != "east" {
		t.Fatal("pending placement not projected", run, err)
	}
	exec(`UPDATE scheduler_tasks SET state='FAILED';
	 UPDATE governance_task_runs SET state='RUNNING' WHERE id IN (SELECT task_id FROM scheduler_tasks);
	 UPDATE governance_delegation_tasks SET state='RUNNING',business_state='EXECUTING' WHERE scheduler_task_id IN (SELECT task_id FROM scheduler_tasks)`)
	check(0) // a failed placement by itself is not a dead letter
	exec(`INSERT INTO scheduler_dead_letters VALUES($1,'r1',2,'east','node_lost: private diagnostic')`, b.Run)
	check(0)
	exec(`UPDATE scheduler_dead_letters SET attempt=1,realm='other'`)
	check(0)
	exec(`UPDATE scheduler_dead_letters SET realm='r1',node_id='other'`)
	check(0)
	exec(`UPDATE scheduler_dead_letters SET node_id='east'; UPDATE scheduler_tasks SET worker_id='user:other'`)
	check(0)
	exec(`UPDATE scheduler_tasks SET worker_id=$1`, b.Worker)
	// A returning node cannot win in the window before the next scan.
	late := domain.TaskResult{TaskID: b.Task, RunID: b.Run, State: "COMPLETED", NodeID: "east", Summary: "late", SessionRef: "old-session"}
	if _, err := st.RecordTaskResult(ctx, "r1", late, "runtime"); !errors.Is(err, store.ErrConflict) {
		t.Fatal("late result accepted after scheduler decision", err)
	}
	type result struct {
		n   int64
		err error
	}
	ch := make(chan result, 2)
	for range 2 {
		go func() { n, err := st.ReconcilePlanRuns(ctx); ch <- result{n, err} }()
	}
	x, y := <-ch, <-ch
	if x.err != nil || y.err != nil || x.n+y.n != 1 {
		t.Fatal("replicas applied a loss more than once", x, y)
	}
	check(0)
	run, err = st.GetTaskRun(ctx, "r1", b.Run)
	if err != nil || run.EndedAt == nil || run.State != "FAILED" || run.FailureKind != "node_lost" {
		t.Fatal("missing scheduler failure", run, err)
	}
	if _, err := st.GetTaskResult(ctx, "r1", b.Task, b.Run); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("dead letter should not create a receipt", err)
	}
}
