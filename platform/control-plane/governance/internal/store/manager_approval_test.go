package store

import (
	"context"
	"errors"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestProjectManagerOwnerReviewRepeatedRecovery(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	seedResultTask(t, s, "repeat", "")
	exec := func(sql string) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE projects(id TEXT PRIMARY KEY, realm TEXT, status TEXT);
 CREATE TABLE project_members(project_id TEXT,user_id TEXT,role TEXT,PRIMARY KEY(project_id,user_id));
 INSERT INTO projects VALUES ('p','realm','active');
 INSERT INTO project_members VALUES ('p','manager','owner'),('p','employee','editor');
 UPDATE governance_delegation_tasks SET project_id='p' WHERE id='repeat';
 INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,active,spec)
 VALUES ('plan','realm','p','manager','room','draft',true,'{"parallel":1}');
 INSERT INTO governance_plan_history(plan_id,rev,spec,author,reason)
 SELECT id,rev,spec,owner_id,'initial' FROM governance_project_plans;
 INSERT INTO governance_plan_bindings(plan_id,node_id,rev,task_id) VALUES ('plan','node',1,'repeat');
 INSERT INTO governance_project_watch(realm,project_id,rev,settings,updated_by,next_at)
 VALUES ('realm','p',1,'{"enabled":true,"review_repeat":true}','manager',now())`)

	failRun := func(id string) {
		t.Helper()
		failure := resultFor("repeat")
		failure.RunID, failure.SessionRef, failure.State = id, "session-"+id, domain.DelegationFailed
		if _, err := s.RecordTaskResult(ctx, "realm", failure, "runtime"); err != nil {
			t.Fatal(err)
		}
	}
	failRun("repeat-run-1")
	// One failure alone does not require project owner approval.
	second, err := s.CreateNextTaskRun(ctx, "realm", "repeat", domain.TaskRun{
		ID: "repeat-run-2", WorkerID: "user:employee", State: domain.DelegationRunning, AssignedNodeID: "device-a",
	})
	if err != nil || second.Attempt != 2 {
		t.Fatal("initial retry", second, err)
	}
	failRun(second.ID)

	review := func(action string, rev int, want error) {
		t.Helper()
		err := s.ReviewRecovery(ctx, "realm", "p", "manager", domain.PlanChange{
			TaskID: "repeat", RunID: second.ID, Expected: rev, Action: action,
		}, false)
		if !errors.Is(err, want) {
			t.Fatalf("%s at revision %d: got %v, want %v", action, rev, err, want)
		}
	}
	third := domain.TaskRun{ID: "repeat-run-3", SchedulerTaskID: "repeat-run-3", WorkerID: "user:employee", State: domain.DelegationQueued}
	denied := func(reason string) {
		t.Helper()
		if _, err := s.CreateNextTaskRun(ctx, "realm", "repeat", third); !errors.Is(err, ErrOwnerReview) {
			t.Fatalf("%s: expected owner gate, got %v", reason, err)
		}
		var unchanged bool
		if err := s.pool.QueryRow(ctx, `SELECT h.run_id=$1 AND t.state='FAILED'
 AND NOT EXISTS(SELECT FROM governance_task_runs WHERE id=$2)
 AND NOT EXISTS(SELECT FROM governance_task_scheduling WHERE run_id=$2)
 FROM governance_progress_heads h JOIN governance_delegation_tasks t ON h.task_id=t.id
 WHERE h.realm='realm' AND t.id='repeat'`, second.ID, third.ID).Scan(&unchanged); err != nil || !unchanged {
			t.Fatal(reason, "denial advanced the current run or outbox", err)
		}
	}

	denied("missing decision")
	review("approve_recovery", 1, nil)
	review("revoke_recovery", 1, nil)
	denied("revoked decision")
	review("approve_recovery", 1, nil)
	exec(`UPDATE governance_recovery_approvals SET approved_at=clock_timestamp()-interval '25 hours'`)
	denied("expired decision")
	review("approve_recovery", 1, nil)
	exec(`UPDATE project_members SET role='editor' WHERE user_id='manager'`)
	denied("former owner")
	review("approve_recovery", 1, ErrForbidden)
	exec(`UPDATE project_members SET role='owner' WHERE user_id='manager';
 UPDATE governance_project_watch SET rev=2`)
	denied("policy revision changed")
	review("approve_recovery", 1, ErrConflict)
	review("approve_recovery", 2, nil)
	accepted, err := s.CreateNextTaskRun(ctx, "realm", "repeat", third)
	if err != nil || accepted.ID != third.ID || accepted.Attempt != 3 {
		t.Fatal("current owner approval must allow retry", accepted, err)
	}
	claims, err := s.ClaimRunSchedules(ctx, 2)
	if err != nil || len(claims) != 1 || claims[0].RunID != third.ID {
		t.Fatal("expected a single scheduling entry for the authorized attempt", claims, err)
	}
}
