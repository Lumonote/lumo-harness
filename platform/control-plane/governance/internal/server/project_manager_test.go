package server

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func TestProjectManagerReportVisibility(t *testing.T) {
	now := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	older, recent := now.Add(-48*time.Hour), now.Add(-time.Hour)
	r := store.ManagerReport{Generated: &now, Titles: map[string]string{"a": "First", "b": "Second", "c": "Third", "d": "Fourth", "deny": "Hidden"}, Facts: []domain.InspectionFact{
		{Task: "no-grant", Active: true, Risk: "failed", Since: &older, Escalated: true},
		{Task: "deny", Review: true, Updated: recent, Risk: "failed", Since: &older, Escalated: true},
		{Task: "a", Active: true, Updated: older, Risk: "stale", Since: &older},
		{Task: "b", Active: true, Updated: recent, Risk: "blocked", Since: &recent, Escalated: true},
		{Task: "c", Review: true, Updated: now.Add(-24 * time.Hour), Risk: "overdue", Since: &older, Escalated: true},
		{Task: "d", Accepted: true, Updated: now.Add(time.Second)},
	}}
	allow := func(project, task string) (bool, error) {
		if project != "p" || task == "no-grant" {
			t.Fatalf("invalid policy scope %q/%q", project, task)
		}
		return task != "deny", nil
	}
	for key, changed := range map[string]int{"latest": 1, "daily:2026-12-15": 1, "weekly:2026-12-15": 3} {
		r.Selected = key
		s, err := summarizeReport(r, allow, "p")
		if err != nil || s.Total != 4 || s.Active != 2 || s.Accepted != 1 || s.Review != 1 || s.Changed != changed || s.Escalated != 2 || len(s.Risks) != 3 || s.Risks[0].Title != "Third" || s.Risks[1].Task != "b" || s.Risks[2].Task != "a" {
			t.Fatal(key, s, err)
		}
	}
	failure := errors.New("policy unavailable")
	s, err := summarizeReport(r, func(_, task string) (bool, error) {
		if task == "b" {
			return false, failure
		}
		return true, nil
	}, "p")
	if !errors.Is(err, failure) || s.Total != 0 || len(s.Risks) != 0 {
		t.Fatal("partial report", s, err)
	}
}

func TestProjectManagerReplicasAndRevocation(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	exec := func(sql string) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE projects(id text PRIMARY KEY,realm text,status text);
 CREATE TABLE project_members(project_id text,user_id text,role text,PRIMARY KEY(project_id,user_id));
 INSERT INTO projects VALUES('p','r1','active');
 INSERT INTO project_members VALUES('p','u1','owner'),('p','u2','viewer');
 INSERT INTO governance_roles(realm,id,name,status) VALUES('r1','manager','Manager','active');
 INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES('r1','u1','manager','fixture'),('r1','u2','manager','fixture');
 INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,spec)
 VALUES('plan','r1','p','u1','room','source','{"nodes":[{"id":"A"}],"reminder_hours":24}');
 INSERT INTO governance_plan_history(plan_id,rev,spec,author,reason) SELECT id,rev,spec,owner_id,'new' FROM governance_project_plans;
 INSERT INTO governance_delegation_tasks(id,realm,title,intent,project_id,requester_user_id,assignee_user_id,state)
 VALUES('t','r1','Delivery','private','p','u1','worker','RUNNING');
 INSERT INTO governance_plan_bindings(plan_id,node_id,rev,task_id) VALUES('plan','A',1,'t');
 INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state) VALUES('one','r1','t',1,'user:worker','RUNNING');
 INSERT INTO governance_task_progress(realm,task_id,run_id,revision,payload) VALUES('r1','t','one',1,'{"status":"blocked"}');`)
	cfg := domain.DefaultManagerSettings()
	cfg.Enabled = true
	if _, err := st.ConfigureManager(ctx, "r1", "p", "u2", cfg); !errors.Is(err, store.ErrForbidden) {
		t.Fatal(err)
	}
	w, err := st.ConfigureManager(ctx, "r1", "p", "u1", cfg)
	if err != nil || w.Settings.Revision != 1 {
		t.Fatal(w, err)
	}
	if _, err = st.ConfigureManager(ctx, "r1", "p", "u1", cfg); !errors.Is(err, store.ErrConflict) {
		t.Fatal(err)
	}
	exec(`UPDATE governance_project_watch SET changed_at=now()-interval '9 days'`)
	type outcome struct {
		worked bool
		err    error
	}
	results := make(chan outcome, 2)
	for range 2 {
		go func() { worked, e := store.New(pool).InspectDueProject(ctx); results <- outcome{worked, e} }()
	}
	first, second := <-results, <-results
	if first.err != nil || second.err != nil || first.worked == second.worked {
		t.Fatal(first, second)
	}
	read := func(user, key string, visible int) store.ManagerReport {
		t.Helper()
		r, e := st.ManagerReport(ctx, "r1", "p", user, key, false)
		if e != nil || len(r.Reports) != 2 {
			t.Fatal(r, e)
		}
		s, e := summarizeReport(r, func(string, string) (bool, error) { return true, nil }, "p")
		if e != nil || s.Total != visible || s.Active != visible || (visible == 0 && len(s.Risks) > 0) {
			t.Fatal(user, key, s, e)
		}
		return r
	}
	r := read("u1", "latest", 1)
	if len(r.Facts) != 1 || r.Facts[0].Risk != "blocked" {
		t.Fatal(r.Facts)
	}
	key := r.Reports[0]
	read("u2", key, 0)
	exec(`INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by) VALUES('r1','t','user','u2','viewer','u1')`)
	read("u2", key, 1)
	exec(`DELETE FROM governance_task_collaborators;
 INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state) VALUES('two','r1','t',2,'user:worker','RUNNING');
 INSERT INTO governance_task_progress(realm,task_id,run_id,revision,payload) VALUES('r1','t','one',2,'{"status":"blocked"}');`)
	read("u2", key, 0)
	if err = st.InspectProject(ctx, "r1", "p", "u1", 1); err != nil {
		t.Fatal(err)
	}
	if f := read("u1", "latest", 1).Facts[0]; f.Run != "two" || f.Risk != "" {
		t.Fatal("stale attempt", f)
	}
	if f := read("u1", key, 1).Facts[0]; f.Run != "one" || f.Risk != "blocked" {
		t.Fatal("history mutated", f)
	}
	cfg = w.Settings
	cfg.Enabled = false
	if _, err = st.ConfigureManager(ctx, "r1", "p", "u1", cfg); err != nil {
		t.Fatal(err)
	}
	if r := read("u1", "latest", 0); r.Generated != nil || r.Watch.Next != nil {
		t.Fatal(r)
	}
	read("u1", key, 1)
	exec(`DELETE FROM project_members WHERE user_id='u2'`)
	if _, err = st.ManagerReport(ctx, "r1", "p", "u2", key, false); !errors.Is(err, store.ErrForbidden) {
		t.Fatal(err)
	}
}
