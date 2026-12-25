package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func TestPortfolioProjection(t *testing.T) {
	now := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	price := 1.25
	p := &domain.ProjectPlan{ID: "plan", Spec: domain.PlanSpec{ReminderHours: 24, Nodes: []domain.PlanNode{
		{ID: "a", Title: "A", Days: 2, Due: "2026-12-18", Instruction: "hidden instruction"},
		{ID: "b", Title: "B", Days: 1, Depends: []string{"a"}},
		{ID: "c", Title: "C", Days: 2, Depends: []string{"a", "b"}},
		{ID: "done", Title: "D"},
	}}, Bindings: map[string]domain.PlanBinding{
		"a":    {Task: "first", State: "QUEUED", Worker: "user:u", Cost: &price},
		"done": {Task: "last", State: "COMPLETED", Business: "DONE"},
	}}
	summary := portfolioSummary{}
	summary.add(p, now)
	if summary.Count != 4 || summary.Done != 1 || summary.Risks != 3 || summary.Cost == nil || *summary.Cost != price || len(summary.Assignments) != 1 || summary.Assignments[0].Downstream != 2 {
		t.Fatal(summary)
	}
	p.Spec.Nodes = append(p.Spec.Nodes, domain.PlanNode{ID: "x", Title: "private", Days: 1, Depends: []string{"a"}})
	p.Bindings["x"] = domain.PlanBinding{Restricted: true, Worker: "private", Cost: &price, State: "RUNNING"}
	summary = portfolioSummary{}
	summary.add(p, now)
	b, err := json.Marshal(summary)
	if err != nil || strings.Contains(string(b), "private") || strings.Contains(string(b), "instruction") || !summary.Limited || summary.Count != 4 || *summary.Cost != price || summary.Assignments[0].Downstream != 2 || summary.Risks != 2 {
		t.Fatal(string(b), err)
	}
}

func TestProjectReportInboxAndOwnerReview(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	exec := func(sql string) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE projects(id text PRIMARY KEY,realm text,status text);
 CREATE TABLE project_members(project_id text,user_id text,role text,PRIMARY KEY(project_id,user_id));
 INSERT INTO projects VALUES('p','r1','active'),('q','r1','active');
 INSERT INTO project_members VALUES('p','u1','owner'),('p','u2','viewer'),('q','u1','owner');
 INSERT INTO governance_roles(realm,id,name,status) VALUES('r1','manager','Manager','active');
 INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES('r1','u1','manager','fixture'),('r1','u2','manager','fixture');
 INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,spec)
 VALUES('plan','r1','p','u1','room','source','{"nodes":[{"id":"A"}],"reminder_hours":24}');
 INSERT INTO governance_plan_history(plan_id,rev,spec,author,reason) SELECT id,rev,spec,owner_id,'new' FROM governance_project_plans;
 INSERT INTO governance_delegation_tasks(id,realm,title,intent,project_id,requester_user_id,assignee_user_id,state)
 VALUES('t','r1','Delivery','private','p','u1','worker','FAILED');
 INSERT INTO governance_plan_bindings(plan_id,node_id,rev,task_id) VALUES('plan','A',1,'t');
 INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state) VALUES('first','r1','t',1,'user:worker','FAILED'),('second','r1','t',2,'user:worker','FAILED');`)
	cfg := domain.DefaultManagerSettings()
	cfg.Enabled = true
	cfg.Notify = "members"
	cfg.ReviewRepeat = true
	if _, err := st.ConfigureManager(ctx, "r1", "p", "u1", cfg); err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE governance_project_watch SET changed_at=now()-interval '10 days'`)
	for range 2 {
		if err := st.InspectProject(ctx, "r1", "p", "u1", 1); err != nil {
			t.Fatal(err)
		}
	}
	notices, err := st.ReportNotices(ctx, "r1", "u2")
	if err != nil || len(notices) != 2 {
		t.Fatal(notices, err)
	}
	plans, large, err := st.PortfolioSnapshot(ctx, "r1", "u1", []string{"p", "q"}, false)
	if err != nil || large || len(plans) != 1 || plans[0].Bindings["A"].Task != "t" {
		t.Fatal(plans, err)
	}
	if _, _, err = st.PortfolioSnapshot(ctx, "r1", "u2", []string{"p", "q"}, false); !errors.Is(err, store.ErrForbidden) {
		t.Fatal(err)
	}
	change := domain.PlanChange{Action: "approve_recovery", Expected: 1, TaskID: "t", RunID: "first"}
	if err = st.ReviewRecovery(ctx, "r1", "p", "u1", change, false); !errors.Is(err, store.ErrConflict) {
		t.Fatal(err)
	}
	change.RunID = "second"
	if err = st.ReviewRecovery(ctx, "r1", "p", "u2", change, false); !errors.Is(err, store.ErrForbidden) {
		t.Fatal(err)
	}
	check := func(granted bool) {
		t.Helper()
		r, err := st.ManagerReport(ctx, "r1", "p", "u1", "latest", false)
		if err != nil || r.Reviews["t"].Run != "second" || r.Reviews["t"].Granted != granted {
			t.Fatal(r, err)
		}
	}
	check(false)
	if err = st.ReviewRecovery(ctx, "r1", "p", "u1", change, false); err != nil {
		t.Fatal(err)
	}
	check(true)
	change.Action = "revoke_recovery"
	if err = st.ReviewRecovery(ctx, "r1", "p", "u1", change, false); err != nil {
		t.Fatal(err)
	}
	check(false)
	exec(`DELETE FROM project_members WHERE user_id='u2'`)
	if n, err := st.ReportNotices(ctx, "r1", "u2"); err != nil || len(n) != 0 {
		t.Fatal(n, err)
	}
	entries := []store.InboxEntry{{ID: "t", Revision: "one"}}
	markers := []store.InboxMarker{{ID: "t", Revision: "one"}}
	if err = st.UpdateInboxMarkers(ctx, "r1", "u1", entries, markers, 60); err != nil {
		t.Fatal(err)
	}
	if err = st.ApplyInboxReminders(ctx, "r1", "u1", entries); err != nil || entries[0].WakeAt == nil {
		t.Fatal(entries, err)
	}
	next := []store.InboxEntry{{ID: "t", Revision: "two"}}
	if err = st.ApplyInboxReminders(ctx, "r1", "u1", next); err != nil || next[0].WakeAt != nil {
		t.Fatal(next, err)
	}
	if err = st.UpdateInboxMarkers(ctx, "r1", "u1", next, markers, 0); !errors.Is(err, store.ErrConflict) {
		t.Fatal(err)
	}
	if err = st.UpdateInboxMarkers(ctx, "r1", "u1", entries, markers, 0); err != nil {
		t.Fatal(err)
	}
	if err = st.ApplyInboxReads(ctx, "r1", "u1", entries); err != nil || !entries[0].Read {
		t.Fatal(entries, err)
	}
}

func TestPortfolioSummaryPagesRecheckMembershipAndVersion(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx := context.Background()
	exec := func(sql string) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE projects(id text PRIMARY KEY,realm text,status text);
 CREATE TABLE project_members(project_id text,user_id text,role text,PRIMARY KEY(project_id,user_id));
 INSERT INTO projects VALUES('p','r1','active'),('q','r1','active');
 INSERT INTO project_members VALUES('p','u1','owner'),('p','u2','viewer'),('q','u1','owner'),('q','u2','viewer');
 INSERT INTO governance_roles(realm,id,name,status) VALUES('r1','manager','Manager','active');
 INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES('r1','u1','manager','fixture'),('r1','u2','manager','fixture');
 INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,spec)
 SELECT 'plan-'||i,'r1',CASE WHEN i<=45 THEN 'p' ELSE 'q' END,'u1','room','source-'||i,
 '{"nodes":[{"id":"A","instruction":"private specification"}],"reminder_hours":24}'
 FROM generate_series(1,49) i;`)
	s, err := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster()}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	s.Register(mux)
	type page struct {
		User      string             `json:"user"`
		Projects  []portfolioSummary `json:"projects"`
		Cursor    string             `json:"next_cursor"`
		Snapshot  string             `json:"snapshot"`
		Unchanged bool               `json:"unchanged"`
	}
	read := func(query, user string, status int) page {
		t.Helper()
		w := collaborationRequest(mux, "GET", "/v1/workforce/portfolio?"+query, user, "")
		if w.Code != status || strings.Contains(w.Body.String(), "private specification") {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		var reply page
		if status == 200 && (json.Unmarshal(w.Body.Bytes(), &reply) != nil || reply.User != user || len(reply.Snapshot) != 64) {
			t.Fatal(w.Body)
		}
		return reply
	}
	const batch = "project=q&project=p"
	first := read(batch, "u1", 200)
	if len(first.Projects) != 2 || first.Projects[0].ID != "q" || first.Projects[0].Count != 3 || first.Projects[1].Count != 45 || first.Cursor == "" {
		t.Fatal(first)
	}
	next := batch + "&cursor=" + first.Cursor
	last := read(next, "u1", 200)
	if len(last.Projects) != 2 || last.Projects[0].Count != 1 || last.Projects[1].Count != 0 || last.Cursor != "" {
		t.Fatal(last)
	}
	if repeated := read(batch+"&known="+first.Snapshot, "u1", 200); !repeated.Unchanged || repeated.Cursor != first.Cursor || repeated.Projects != nil {
		t.Fatal(repeated)
	}
	read(next, "u2", 400)
	read("project=p&cursor="+first.Cursor, "u1", 400)
	read(next+"&cursor=x", "u1", 400)
	read(batch+"&known=bad", "u1", 400)
	exec(`UPDATE governance_project_plans SET issues='{"A":"blocked"}' WHERE project_id='p'`)
	if changed := read(batch+"&known="+first.Snapshot, "u1", 200); changed.Unchanged || len(changed.Projects) != 2 || changed.Projects[1].Risks != 45 {
		t.Fatal(changed)
	}
	exec(`DELETE FROM project_members WHERE project_id='q' AND user_id='u1'`)
	read(next+"&known="+last.Snapshot, "u1", 403)
}
