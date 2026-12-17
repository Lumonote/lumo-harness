package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func TestProjectPlanSnapshotReauthorizesUnchangedVersion(t *testing.T) {
	p := &domain.ProjectPlan{ID: "id", Realm: "r", Project: "p", Revision: 2, Bindings: map[string]domain.PlanBinding{"a": {Task: "ta"}}}
	stamp, err := planSnapshot(p, "u", "editor", "")
	if err != nil || len(stamp) != 64 {
		t.Fatal(stamp, err)
	}
	for _, v := range [][3]string{{"other", "editor", ""}, {"u", "viewer", ""}, {"u", "editor", "room"}} {
		if s, _ := planSnapshot(p, v[0], v[1], v[2]); s == stamp {
			t.Fatal("identity scope", v)
		}
	}
	for _, b := range []domain.PlanBinding{{Restricted: true}, {Task: "ta", Run: "new"}, {Task: "ta", Attempt: 2}, {Task: "ta", Business: "DONE"}} {
		p.Bindings["a"] = b
		if s, _ := planSnapshot(p, "u", "editor", ""); s == stamp {
			t.Fatal("stale snapshot", b)
		}
	}
}

func TestProjectPlanCrossProjectQueue(t *testing.T) {
	p := func(id, project string, nodes ...domain.PlanNode) *domain.ProjectPlan {
		return &domain.ProjectPlan{ID: id, Project: project, Realm: "r", Active: true, Spec: domain.PlanSpec{Parallel: 2, Nodes: nodes}, Bindings: map[string]domain.PlanBinding{}}
	}
	a := p("a", "one", domain.PlanNode{ID: "low"}, domain.PlanNode{ID: "a1", Priority: 5}, domain.PlanNode{ID: "a2", Priority: 5}, domain.PlanNode{ID: "blocked", Priority: 9, Depends: []string{"low"}})
	b := p("b", "one", domain.PlanNode{ID: "b1", Priority: 5})
	c := p("c", "two", domain.PlanNode{ID: "c1", Priority: 5}, domain.PlanNode{ID: "c2", Priority: 5}, domain.PlanNode{ID: "late", Priority: 5, Due: "2026-12-17"}, domain.PlanNode{ID: "early", Priority: 5, Due: "2026-12-16"})
	d := p("d", "three", domain.PlanNode{ID: "urgent", Priority: 8})
	e := p("e", "four", domain.PlanNode{ID: "paused", Priority: 9})
	e.Active = false
	for _, batch := range [][]*domain.ProjectPlan{{a, b, c, d, e}, {e, d, c, b, a}} {
		var got []string
		for _, item := range domain.ReadyPlanQueue(batch) {
			got = append(got, item.Node.ID)
		}
		if strings.Join(got, ",") != "urgent,early,late,a1,c1,a2,c2,b1,low" || a.Spec.Nodes[0].ID != "low" {
			t.Fatal(got)
		}
	}
	a.Updated = time.Now()
	b.Updated = a.Updated
	queue := domain.ReadyPlanQueue([]*domain.ProjectPlan{a, b, c})
	if queue[2].Node.ID != "c1" {
		t.Fatal("recent dispatch should rotate the next turn")
	}
	c.Bindings["early"] = domain.PlanBinding{Task: "t", State: "RUNNING"}
	c.Bindings["late"] = domain.PlanBinding{Task: "u", State: "QUEUED"}
	if len(domain.ReadyPlanQueue([]*domain.ProjectPlan{c})) != 0 {
		t.Fatal("parallel cap")
	}
}

func TestProjectPlanSharedCapacity(t *testing.T) {
	cache := scanProfiles{}
	for _, key := range []planScope{{"r", "a"}, {"r", "b"}, {"other", "a"}} {
		cache[key] = []domain.UserProfile{{WorkerID: "agent:one", WorkerKind: domain.WorkerAgent, MaxConcurrency: 2, Tags: []string{key.project}}, {WorkerID: "user:two", WorkerKind: domain.WorkerHuman}}
	}
	cache.assigned("r", "agent:one")
	cache.assigned("r", "user:two")
	for key, profiles := range cache {
		want := 1
		if key.realm != "r" {
			want = 0
		}
		if profiles[0].Tags[0] != key.project || profiles[0].ActiveTasks != want || profiles[0].Load != float64(want)/2 || profiles[1].ActiveTasks != want || profiles[1].Load != 0 {
			t.Fatal(key, profiles)
		}
	}
}

func TestProjectPlanInputVisibility(t *testing.T) {
	p := domain.ProjectPlan{Bindings: map[string]domain.PlanBinding{
		"A": {Task: "a"}, "B": {Restricted: true}, "C": {Task: "c", Inputs: []domain.PlanInput{{Node: "A", Run: "ok"}, {Node: "B", Run: "hidden"}, {Node: "missing", Run: "unknown"}}},
	}}
	filterPlanInputs(&p)
	inputs := p.Bindings["C"].Inputs
	if len(inputs) != 1 || inputs[0].Run != "ok" {
		t.Fatalf("unexpected inputs: %+v", inputs)
	}
}

func TestProjectPlanWorkerIssues(t *testing.T) {
	worker := domain.DelegationCandidate{WorkerKind: domain.WorkerHuman, Eligible: true, ActiveTasks: 3}
	if planWorkerIssue(worker, 0) != "" || planWorkerIssue(worker, 3) == "" {
		t.Fatal("incorrect human capacity")
	}
	worker.WorkerKind = domain.WorkerAgent
	if planWorkerIssue(worker, 1) != "" {
		t.Fatal("human limit must not apply to agents")
	}
	worker.Eligible = false
	worker.Rationale = []string{"负载 99% 超过 80% 派单阈值", "置信度分档 private"}
	if got := planWorkerIssue(worker, 1); got != "执行资源负载过高，等待容量释放" {
		t.Fatal(got)
	}
}

func TestProjectPlanClusterGate(t *testing.T) {
	s, err := New(nil, Config{DeploymentMode: domain.ModeStandalone}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	s.Register(mux)
	for _, method := range []string{"GET", "POST"} {
		w := collaborationRequest(mux, method, "/v1/projects/p1/plans", "u1", "")
		if w.Code != 403 {
			t.Fatal(w.Code)
		}
	}
}

func TestProjectPlanAtomicDispatchAndRecovery(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `CREATE TABLE projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);
 CREATE TABLE project_members(project_id TEXT,user_id TEXT,role TEXT,PRIMARY KEY(project_id,user_id));
 INSERT INTO projects VALUES('p1','r1','active');
 INSERT INTO project_members VALUES('p1','u1','editor'),('p1','u2','viewer'),('p1','worker','editor');
 INSERT INTO governance_users(realm,id,display_name,status) SELECT 'r1','external-'||i,'A outside '||i,'active' FROM generate_series(1,201) i;
 INSERT INTO governance_roles(realm,id,name,status) VALUES('r1','manager','Manager','active');
 INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES('r1','u1','manager','fixture'),('r1','u2','manager','fixture');`)
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), SchedulerURL: "http://scheduler.invalid"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := http.NewServeMux()
	s.Register(h)
	path := "/v1/projects/p1/plans"
	defaults := `{"action":"defaults","expected_realm":"r1","expected_user":"u1","defaults":{"revision":0,"worker":"worker","reviewer":"u2","reminder_hours":12}}`
	if w := collaborationRequest(h, "POST", path, "u1", defaults); w.Code != 403 {
		t.Fatalf("editor must not set defaults: %d %s", w.Code, w.Body)
	}
	if _, err := pool.Exec(ctx, `UPDATE project_members SET role='owner' WHERE user_id='u1'`); err != nil {
		t.Fatal(err)
	}
	for _, code := range []int{200, 409} {
		if w := collaborationRequest(h, "POST", path, "u1", defaults); w.Code != code {
			t.Fatalf("defaults CAS: %d %s", w.Code, w.Body)
		}
	}
	if w := collaborationRequest(h, "GET", path+"?defaults=1", "u2", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"reminder_hours":12`) {
		t.Fatal(w.Code, w.Body)
	}
	body := `{"action":"create","room":"room","source":"run","spec":{"title":"Release","parallel":2,"reminder_hours":12,"nodes":[{"id":"A","title":"Report","instruction":"report","worker":"user:worker","due":"2026-12-24","criteria":["OK"],"policy":"accepted"},{"id":"B","title":"Review","instruction":"review","criteria":["OK"],"depends":["A"],"policy":"accepted"}]}}`
	body = strings.Replace(body, `"action"`, `"expected_realm":"r1","expected_user":"u1","action"`, 1)
	if w := collaborationRequest(h, "POST", path, "u2", body); w.Code != 409 {
		t.Fatalf("account changed: %d", w.Code)
	}
	if w := collaborationRequest(h, "POST", path, "u2", strings.Replace(body, `"u1"`, `"u2"`, 1)); w.Code != 403 {
		t.Fatalf("viewer: %d %s", w.Code, w.Body)
	}
	if w := collaborationRequest(h, "POST", path, "u1", strings.Replace(body, `"create"`, `"preflight"`, 1)); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	var count int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM governance_project_plans`).Scan(&count); err != nil || count != 0 {
		t.Fatal("preflight wrote a plan", err, count)
	}
	preview := `{"action":"preview","expected_realm":"r1","expected_user":"u1","spec":{"nodes":[{"instruction":"report"}]}}`
	if w := collaborationRequest(h, "POST", path, "u1", preview); w.Code != 200 || !strings.Contains(w.Body.String(), `"worker_id":"user:worker"`) || strings.Contains(w.Body.String(), "external-") {
		t.Fatal(w.Code, w.Body)
	}
	var id string
	for range 2 {
		w := collaborationRequest(h, "POST", path, "u1", body)
		var result map[string]string
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result["id"] == "" || id != "" && id != result["id"] {
			t.Fatalf("create: %d %s", w.Code, w.Body)
		}
		id = result["id"]
	}
	if w := collaborationRequest(h, "POST", path, "u1", `{"action":"start","expected_realm":"r1","expected_user":"u1","id":"`+id+`","expected":1}`); w.Code != 200 {
		t.Fatal(w.Body)
	}
	plans, err := st.PendingPlans(ctx)
	if err != nil || len(plans) != 1 {
		t.Fatal(err, len(plans))
	}
	var wg sync.WaitGroup
	for range 2 {
		p := *plans[0]
		p.Bindings = map[string]domain.PlanBinding{}
		p.Spec.Nodes = append([]domain.PlanNode{}, p.Spec.Nodes...)
		wg.Add(1)
		go func() { defer wg.Done(); s.advancePlans(ctx, []*domain.ProjectPlan{&p}) }()
	}
	wg.Wait()
	for _, query := range []string{`SELECT count(*) FROM governance_plan_bindings`, `SELECT count(*) FROM governance_delegation_tasks`, `SELECT count(*) FROM governance_task_runs`, `SELECT count(*) FROM governance_task_scheduling`, `SELECT count(*) FROM governance_conversation_task_links`} {
		var count int
		if err := pool.QueryRow(ctx, query).Scan(&count); err != nil || count != 1 {
			t.Fatal(query, count, err)
		}
	}
	w := collaborationRequest(h, "GET", path+"?id="+id, "u2", "")
	var page struct {
		Plans []domain.ProjectPlan `json:"plans"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil || len(page.Plans) != 1 || !page.Plans[0].Bindings["A"].Restricted {
		t.Fatal(w.Body)
	}
	feedPath := path + "?events=1&id=" + id
	var first struct {
		Snapshot string
		Activity store.PlanActivity
	}
	w = collaborationRequest(h, "GET", feedPath, "u1", "")
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &first) != nil || first.Activity.Head == "" || first.Snapshot == "" || len(first.Activity.Events) != 3 {
		t.Fatal(w.Code, w.Body)
	}
	if _, err = pool.Exec(ctx, `INSERT INTO governance_task_audit(id,realm,task_id,event,actor,detail,created_at)
 SELECT 'test-audit',realm,task_id,'progress_updated','worker',jsonb_build_object('run_id',id,'status','blocked','summary','not-for-feed'),now()+interval '1 second' FROM governance_task_runs`); err != nil {
		t.Fatal(err)
	}
	feedPath += "&known=" + first.Snapshot + "&after=" + first.Activity.Head
	w = collaborationRequest(h, "GET", feedPath, "u1", "")
	var delta struct {
		Unchanged bool
		Activity  store.PlanActivity
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &delta) != nil || !delta.Unchanged || delta.Activity.Mode != "delta" || len(delta.Activity.Events) != 1 || delta.Activity.Events[0].Attempt != 1 || strings.Contains(w.Body.String(), "not-for-feed") {
		t.Fatal(w.Code, w.Body)
	}
	w = collaborationRequest(h, "GET", feedPath, "u2", "")
	var limited struct{ Activity store.PlanActivity }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &limited) != nil || limited.Activity.Mode != "reset" || len(limited.Activity.Events) != 2 || strings.Contains(w.Body.String(), "progress_updated") {
		t.Fatal(w.Code, w.Body)
	}
	if _, err = pool.Exec(ctx, `DELETE FROM project_members WHERE user_id='u2'`); err != nil {
		t.Fatal(err)
	}
	if w = collaborationRequest(h, "GET", path, "u2", ""); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	verifyRecoveryRace(t, st, h, pool, id)
	verifyPlanReassignment(t, s, h, pool, id)
}
