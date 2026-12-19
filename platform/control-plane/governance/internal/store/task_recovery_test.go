package store

import (
	"errors"
	"os"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestProjectPlanRecoveryMigration(t *testing.T) {
	facts, err := os.ReadFile("../../../../deploy/migrations/069_progress_facts.sql")
	if err != nil || string(facts) != progressFactsDDL {
		t.Fatal("incremental progress migration differs from startup schema", err)
	}
	turns, err := os.ReadFile("../../../../deploy/migrations/068_governance_delivery.sql")
	if err != nil || string(turns) != deliveryTurnsDDL {
		t.Fatal("delivery fairness migration differs from startup schema", err)
	}
	notices, err := os.ReadFile("../../../../deploy/migrations/067_manager_notices.sql")
	if err != nil || string(notices) != managerNoticesDDL {
		t.Fatal("manager notices migration differs from startup schema", err)
	}
	leases, err := os.ReadFile("../../../../deploy/migrations/066_run_delivery_leases.sql")
	if err != nil || string(leases) != runDeliveryDDL {
		t.Fatal("delivery lease migration differs from startup schema", err)
	}
	data, err := os.ReadFile("../../../../deploy/migrations/065_run_scheduling.sql")
	if err != nil || string(data) != taskSchedulingDDL {
		t.Fatal("scheduling outbox migration differs from startup schema", err)
	}
}

func TestProjectPlanRecoveryFence(t *testing.T) {
	task := domain.DelegatedTask{Realm: "r", ID: "t", ProjectID: "p", AssigneeWorkerID: "agent:a", SchedulerTaskID: "old", AssignedNodeID: "west", State: "FAILED"}
	current := domain.TaskRun{Realm: "r", TaskID: "t", ID: "old", SchedulerTaskID: "old", Attempt: 1, State: "FAILED", WorkerID: "agent:a", AssignedNodeID: "west"}
	expected := PlanRecovery{Realm: "r", User: "owner", Project: "p", Plan: "plan", Revision: 1, Run: "old", Attempt: 1, Worker: "agent:a", Node: "west", State: "FAILED", AvoidNode: true}
	if err := expected.validate(task, current, "owner"); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*PlanRecovery){
		func(e *PlanRecovery) { e.User = "other" }, func(e *PlanRecovery) { e.Realm = "other" },
		func(e *PlanRecovery) { e.Project = "other" }, func(e *PlanRecovery) { e.Worker = "agent:b" },
		func(e *PlanRecovery) { e.Run = "new" }, func(e *PlanRecovery) { e.Attempt++ },
		func(e *PlanRecovery) { e.Node = "east" }, func(e *PlanRecovery) { e.State = "BLOCKED" },
	} {
		e := expected
		change(&e)
		if err := e.validate(task, current, "owner"); !errors.Is(err, ErrConflict) {
			t.Fatalf("stale confirmation accepted: %+v: %v", e, err)
		}
	}
	for _, change := range []func(*domain.TaskRun){
		func(r *domain.TaskRun) { r.State = "RUNNING" }, func(r *domain.TaskRun) { r.State = "COMPLETED" },
		func(r *domain.TaskRun) { r.ID = "new"; r.Attempt++ }, func(r *domain.TaskRun) { r.WorkerID = "agent:b" },
		func(r *domain.TaskRun) { r.AssignedNodeID = "east" }, func(r *domain.TaskRun) { r.TaskID = "another" },
	} {
		r := current
		change(&r)
		if err := expected.validate(task, r, "owner"); !errors.Is(err, ErrConflict) {
			t.Fatalf("inconsistent task/run accepted: %+v: %v", r, err)
		}
	}
}
