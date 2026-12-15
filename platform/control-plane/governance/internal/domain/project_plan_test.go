package domain

import (
	"testing"
	"time"
)

func TestProjectPlanDefaultAssignments(t *testing.T) {
	for _, d := range []PlanDefaults{
		{Worker: "dev", Reviewer: "dev", ReminderHours: 24},
		{Worker: "dev", Reviewer: "review", ReminderHours: 0},
		{Revision: -1, ReminderHours: 1},
		{ReminderHours: 721},
	} {
		if d.Valid() {
			t.Fatal("invalid defaults accepted", d)
		}
	}
	if !(PlanDefaults{Worker: "dev", Reviewer: "review", ReminderHours: 24}).Valid() {
		t.Fatal("valid defaults rejected")
	}
}

func TestProjectPlanCommitmentSurvivesRetry(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	item := WorkforceProgressItem{Task: DelegatedTask{State: DelegationRunning}, Run: &TaskRun{ID: "new", CreatedAt: now.Add(-3 * time.Hour)}, Progress: &TaskProgress{RunID: "old", UpdatedAt: now}, Commitment: "2026-12-14", ReminderHours: 2}
	item.ApplyPlanHealth(now)
	if !item.Health.Stale || !item.Health.Overdue {
		t.Fatal(item.Health)
	}
	item.Task.BusinessState = BusinessDone
	item.Health = TaskProgressHealth{}
	item.ApplyPlanHealth(now)
	if item.Health.Stale || item.Health.Overdue {
		t.Fatal("accepted work must close reminders")
	}
}

func TestProjectPlanDependencies(t *testing.T) {
	n := PlanNode{ID: "A", Title: "接口", Instruction: "实现接口", Criteria: []string{"测试通过"}, Policy: "accepted"}
	b := n
	b.ID = "B"
	c := n
	c.ID = "C"
	c.Depends = []string{"A", "B"}
	spec := PlanSpec{Title: "发布", Parallel: 2, ReminderHours: 24, Nodes: []PlanNode{n, b, c}}
	change := PlanChange{Action: "create", Spec: spec, Source: "flow"}
	if err := change.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{".", "..", "a/b"} {
		bad := change
		bad.Source = invalid
		if bad.Validate() == nil {
			t.Fatal("invalid source accepted", invalid)
		}
	}
	for _, invalid := range [][]string{{"C"}, {"A"}, {"B", "B"}, {"other"}} {
		change.Spec.Nodes[0].Depends = invalid
		if change.Validate() == nil {
			t.Fatal("invalid graph", invalid)
		}
	}
	change.Spec.Nodes[0].Depends = nil
	p := ProjectPlan{Spec: spec, Active: true, Bindings: map[string]PlanBinding{}}
	if !p.Ready(n) || p.Ready(c) {
		t.Fatal("wrong initial frontier")
	}
	p.Bindings["A"] = PlanBinding{Task: "1", State: DelegationCompleted, Business: BusinessDone}
	p.Bindings["B"] = PlanBinding{Task: "2", State: DelegationCompleted, Business: BusinessInReview}
	if p.Ready(c) || p.Ready(n) {
		t.Fatal("pending review or duplicate dispatch")
	}
	intermediate := c
	intermediate.Policy = "completed"
	if !p.Ready(intermediate) {
		t.Fatal("intermediate computation should advance")
	}
	p.Bindings["B"] = PlanBinding{Task: "2", State: DelegationCompleted, Business: BusinessDone}
	if !p.Ready(c) {
		t.Fatal("accepted dependencies did not advance")
	}
	p.Active = false
	if p.Ready(c) {
		t.Fatal("paused plan dispatched")
	}
	p.Active = true
	p.Bindings["D"] = PlanBinding{Task: "3", State: DelegationRunning}
	p.Spec.Parallel = 1
	if p.Ready(c) {
		t.Fatal("concurrency exceeded")
	}
}
