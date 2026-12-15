package store

import (
	"errors"
	"strconv"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestProjectPlanBatchWindow(t *testing.T) {
	var plans []*domain.ProjectPlan
	for i := 0; i < 32; i++ {
		id := strconv.Itoa(i)
		plans = append(plans, &domain.ProjectPlan{ID: id, Project: id, Active: true, Spec: domain.PlanSpec{Parallel: 1, Nodes: []domain.PlanNode{{ID: "A", Priority: 2}}}})
	}
	plans[0].Spec.Nodes[0].Priority = 0
	plans[1].Spec.Nodes[0].Priority = 0
	plans[30].Spec.Nodes[0].Priority = 9
	plans[30].Spec.Nodes[0].Depends = []string{"missing"}
	plans[31].Spec.Nodes[0].Priority = 8
	batch := scanBatch(plans)
	if len(batch) != 8 || batch[0] != plans[0] || batch[1] != plans[1] || batch[2] != plans[31] {
		t.Fatal("aging or priority lost", batch)
	}
	seen := map[string]bool{}
	for _, p := range batch {
		if p == plans[30] || seen[p.ID] {
			t.Fatal("not ready or duplicate", p.ID)
		}
		seen[p.ID] = true
	}
}

func TestProjectPlanApprovalFence(t *testing.T) {
	for _, decision := range []string{"approve", "reject", "withdraw"} {
		t.Run(decision, func(t *testing.T) {
			plan := domain.ProjectPlan{Owner: "planner", Revision: 7, Spec: domain.PlanSpec{Title: "before", Nodes: []domain.PlanNode{{ID: "A", Title: "bound", Due: "2026-12-16"}}}, Bindings: map[string]domain.PlanBinding{"A": {Task: "task"}}}
			change := domain.PlanChange{Action: "revise", Expected: 7, Reason: "delay", Spec: domain.PlanSpec{Title: "after", Nodes: []domain.PlanNode{{ID: "A", Title: "changed", Due: "2026-12-18"}}}}
			if _, err := amendPlan(&plan, change, "planner", "editor"); !errors.Is(err, ErrConflict) {
				t.Fatalf("changed dispatch: %v", err)
			}
			change.Spec.Nodes[0].Title = "bound"
			if _, err := amendPlan(&plan, change, "planner", "editor"); err != nil || plan.Pending == nil || plan.Spec.Nodes[0].Due != "2026-12-16" {
				t.Fatal("proposal changed the effective date", err)
			}
			plan.Revision++
			if _, err := amendPlan(&plan, domain.PlanChange{Action: "start", Expected: 8}, "planner", "editor"); !errors.Is(err, ErrConflict) {
				t.Fatal("started pending plan")
			}
			if _, err := amendPlan(&plan, domain.PlanChange{Action: "approve", Expected: 8}, "planner", "editor"); !errors.Is(err, ErrForbidden) {
				t.Fatal("editor approved")
			}
			if _, err := amendPlan(&plan, domain.PlanChange{Action: "approve", Expected: 7}, "lead", "owner"); !errors.Is(err, ErrConflict) {
				t.Fatal("approved a stale version")
			}
			user, role := "lead", "owner"
			if decision == "withdraw" {
				user, role = "planner", "editor"
			}
			if _, err := amendPlan(&plan, domain.PlanChange{Action: decision, Expected: 8, Reason: "review"}, user, role); err != nil || plan.Active || plan.Pending != nil || (plan.Spec.Title == "after") != (decision == "approve") {
				t.Fatal("bad decision", plan, err)
			}
		})
	}
}
