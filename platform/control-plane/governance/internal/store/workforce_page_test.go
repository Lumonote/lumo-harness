package store

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Validate every filtered summary against the original detail-based domain
// calculations, including an empty last page and a resource-specific denial.
func TestWorkforcePageSQLMatchesDomain(t *testing.T) {
	s := progressTestStore(t)
	ctx := context.Background()
	for _, id := range []string{"review", "accepted", "blocked", "risk", "plan", "unchanged"} {
		seedResultTask(t, s, id, "")
	}
	due := time.Now().Add(-48 * time.Hour).UTC()
	for _, id := range []string{"risk", "accepted", "blocked"} {
		progress := progressUpdate(id)
		progress.Status = "at_risk"
		progress.DueAt = &due
		progress.Summary = "ÜBER 风险 20%_"
		if id == "blocked" {
			progress.Status = "blocked"
			progress.BlockedReason = "policy"
		}
		if _, err := s.RecordTaskProgress(ctx, "realm", id, progress, "employee"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.pool.Exec(ctx, `
 UPDATE governance_delegation_tasks SET created_at=now()-interval '2 hours',updated_at=now()-interval '2 hours';
 UPDATE governance_delegation_tasks SET assignee_worker_id='agent:a' WHERE id IN ('blocked','review');
 UPDATE governance_delegation_tasks SET business_state='VERIFYING' WHERE id='review';
 UPDATE governance_delegation_tasks SET business_state='DONE' WHERE id='accepted';
 UPDATE governance_delegation_tasks SET assignee_worker_id=NULL,assignee_user_id='',business_state=NULL WHERE id='unchanged';
 INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,spec)
 VALUES('p','realm','project','manager','room','source','{"nodes":[{"id":"n","due":"2001-01-01"}],"reminder_hours":1}');
 INSERT INTO governance_plan_history(plan_id,rev,spec,author,reason) VALUES('p',1,'{}','manager','test');
 INSERT INTO governance_plan_bindings(plan_id,node_id,rev,task_id) VALUES('p','n',1,'plan');
 INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state,created_at)
 VALUES('plan-r2','realm','plan',2,'user:employee','RUNNING',now()-interval '4 hours'),
 ('stale-r2','realm','unchanged',2,'user:employee','RUNNING',now()-interval '26 hours')`); err != nil {
		t.Fatal(err)
	}
	all, err := s.WorkforceProgressSnapshot(ctx, "realm", "manager", true, false, true)
	if err != nil || len(all) != 6 {
		t.Fatal(err, len(all))
	}
	denied := func(project, id string) (bool, error) { return id != "blocked", nil }
	for _, filter := range []domain.WorkforceProgressFilter{
		{}, {Risk: "active"}, {Risk: "accepted"}, {Risk: "blocked"}, {Risk: "stale"}, {Risk: "awaiting_review"}, {Risk: "overdue"}, {Risk: "at_risk"},
		{WorkerKind: "unassigned"}, {WorkerKind: "agent"}, {WorkerKind: "employee"}, {Query: "über"}, {Query: "20%_"}, {Query: "_invalid"}, {Query: "风险"},
	} {
		filter.Normalize()
		for _, withOPA := range []bool{false, true} {
			q := WorkforceQuery{Realm: "realm", UserID: "manager", Scope: "all", Admin: true, Limit: 2, Filter: filter}
			visible := all
			if withOPA {
				visible = nil
				q.Authorize = denied
				for _, item := range all {
					if item.Task.ID != "blocked" {
						visible = append(visible, item)
					}
				}
			}
			for {
				after, encode, err := WorkforceProgressCursor(q.Realm, q.UserID, q.Scope, q.Filter, q.Cursor)
				if err != nil {
					t.Fatal(err)
				}
				want := BuildWorkforceProgressPage(visible, filter, q.Limit, after, encode)
				got, err := s.ReadWorkforcePage(ctx, q)
				if err != nil || !reflect.DeepEqual(got, want) {
					t.Fatalf("filter=%+v opa=%v err=%v got=%+v want=%+v", filter, withOPA, err, got, want)
				}
				if got.NextCursor == "" {
					break
				}
				q.Cursor = got.NextCursor
			}
		}
	}
}

func TestWorkforceFactsRetryAndRevocation(t *testing.T) {
	s := progressTestStore(t)
	ctx := context.Background()
	seedResultTask(t, s, "retry", "")
	seedResultTask(t, s, "other", "")
	p := progressUpdate("retry")
	p.Status = "blocked"
	p.BlockedReason = "policy"
	if _, err := s.RecordTaskProgress(ctx, "realm", "retry", p, "employee"); err != nil {
		t.Fatal(err)
	}
	// Emulate a database upgraded from 064, with a checkpoint already present.
	if _, err := s.pool.Exec(ctx, `DROP TRIGGER governance_progress_measures ON governance_progress_heads;
 ALTER TABLE governance_progress_heads DROP COLUMN run_created_at,DROP COLUMN checkpoint_status,DROP COLUMN checkpoint_at,DROP COLUMN due_at;`+progressFactsDDL+`
 CREATE TABLE projects(id text PRIMARY KEY,realm text,status text);
 CREATE TABLE project_members(project_id text,user_id text);
 INSERT INTO projects VALUES('p','realm','active');
 INSERT INTO project_members VALUES('p','manager');
 UPDATE governance_delegation_tasks SET project_id='p';`); err != nil {
		t.Fatal(err)
	}
	q := WorkforceQuery{Realm: "realm", UserID: "manager", Scope: "mine", Limit: 1}
	first, err := s.ReadWorkforcePage(ctx, q)
	if err != nil || first.Summary.Blocked != 1 || first.Summary.Total != 2 || first.NextCursor == "" {
		t.Fatal(first.Summary, err)
	}
	q.Cursor = first.NextCursor
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state)
 VALUES('retry-r2','realm','retry',2,'user:employee','RUNNING');
 INSERT INTO governance_task_progress(realm,task_id,run_id,revision,payload) VALUES('realm','retry','retry-run-1',2,'{"status":"blocked"}')`); err != nil {
		t.Fatal(err)
	}
	second, err := s.ReadWorkforcePage(ctx, q)
	if err != nil || second.Summary.Blocked != 0 || second.Summary.Total != 2 || len(second.Items) != 1 || second.Items[0].Task.ID == first.Items[0].Task.ID {
		t.Fatal(second.Summary, err)
	}
	fail := errors.New("OPA unreachable")
	q.Authorize = func(string, string) (bool, error) { return false, fail }
	if _, err := s.ReadWorkforcePage(ctx, q); !errors.Is(err, fail) {
		t.Fatal("policy error ignored", err)
	}
	if _, err := s.pool.Exec(ctx, `DELETE FROM project_members`); err != nil {
		t.Fatal(err)
	}
	for _, opa := range []bool{true, false} {
		if !opa {
			q.Authorize = nil
		}
		page, err := s.ReadWorkforcePage(ctx, q)
		if err != nil || page.Summary.Total != 0 || len(page.Items) != 0 {
			t.Fatal("revoked membership leaked through continuation", err, page.Summary)
		}
	}
}
