package planner

import (
	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"testing"
)

func TestDesktopOwnershipAndExistingHardConstraints(t *testing.T) {
	node := domain.Node{NodeID: "desktop", Realm: "realm", ClusterID: "cluster", WorkerID: "user:owner", Capacity: 1,
		Residency: "local", Capabilities: []string{domain.DesktopTaskCapability}}
	task := domain.Task{Realm: "realm", WorkerID: "user:owner", Requires: []domain.Requirement{{Key: domain.DesktopTaskCapability}}}
	if Pick(task, []domain.Node{node}, nil) == nil {
		t.Fatal("owner cannot place desktop task")
	}
	for name, mutate := range map[string]func(*domain.Task, *domain.Node){
		"other owner":       func(t *domain.Task, _ *domain.Node) { t.WorkerID = "user:other" },
		"agent":             func(t *domain.Task, _ *domain.Node) { t.WorkerID = "agent:owner" },
		"infrastructure":    func(t *domain.Task, _ *domain.Node) { t.WorkerID = ""; t.Requires = nil },
		"stale snapshot":    func(_ *domain.Task, n *domain.Node) { n.WorkerID = "" },
		"realm":             func(t *domain.Task, _ *domain.Node) { t.Realm = "other" },
		"cluster":           func(t *domain.Task, _ *domain.Node) { t.ClusterID = "other" },
		"residency":         func(t *domain.Task, _ *domain.Node) { t.Residency = "remote" },
		"subagent protocol": func(t *domain.Task, _ *domain.Node) { t.Requires = []domain.Requirement{{Key: "subagent"}} },
		"extra capability":  func(t *domain.Task, _ *domain.Node) { t.Requires = append(t.Requires, domain.Requirement{Key: "gpu"}) },
		"avoid":             func(t *domain.Task, _ *domain.Node) { t.AvoidNodes = []string{"desktop"} },
		"unproven version":  func(_ *domain.Task, n *domain.Node) { n.ClusterVersionUnproven = true },
	} {
		t.Run(name, func(t *testing.T) {
			request, candidate := task, node
			mutate(&request, &candidate)
			if got := Pick(request, []domain.Node{candidate}, nil); got != nil {
				t.Fatalf("normal placement bypassed %s", name)
			}
			if got := FullEligibleNodes(request, []domain.Node{candidate}, map[string]int{"desktop": 1}); len(got) != 0 {
				t.Fatalf("preemption bypassed %s", name)
			}
		})
	}
	if Pick(task, []domain.Node{node}, map[string]int{"desktop": 1}) != nil {
		t.Fatal("device capacity exceeded")
	}
}
