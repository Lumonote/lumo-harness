package planner

import (
	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"testing"
)

func TestRequiredNodeNeverFallsBack(t *testing.T) {
	task := domain.Task{Realm: "r", RequiredNodeID: "original"}
	nodes := []domain.Node{{NodeID: "a", Realm: "r", Capacity: 5}, {NodeID: "original", Realm: "r", Capacity: 2}}
	if p := Pick(task, nodes, map[string]int{}); p == nil || p.NodeID != "original" {
		t.Fatal(p)
	}
	for _, variants := range [][]domain.Node{nodes[:1], {{NodeID: "original", Realm: "other", Capacity: 2}}, {{NodeID: "original", Realm: "r", Capacity: 2, ClusterState: domain.ClusterDown}}} {
		if p := Pick(task, variants, map[string]int{}); p != nil {
			t.Fatal("unsafe fallback", p)
		}
	}
	if p := Pick(task, nodes, map[string]int{"original": 2}); p != nil {
		t.Fatal("full original must queue", p)
	}
	if len(FullEligibleNodes(task, nodes, map[string]int{"a": 5, "original": 2})) != 1 {
		t.Fatal("preemption ignores pin")
	}
}
func TestRequiredNodeValidation(t *testing.T) {
	for _, id := range []string{"", "node-1", "desktop:abc.def_1"} {
		if !domain.ValidRequiredNodeID(id) {
			t.Fatal(id)
		}
	}
	for _, id := range []string{"..", "node/path", " node", "node\n", "-start", "节点"} {
		if domain.ValidRequiredNodeID(id) {
			t.Fatal(id)
		}
	}
}
