package store

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestProjectPlanActivityCursorScope(t *testing.T) {
	p := &domain.ProjectPlan{ID: "id", Realm: "r", Project: "p", Bindings: map[string]domain.PlanBinding{"a": {Task: "ta"}, "b": {Task: "tb", Restricted: true}}}
	scope, ids := activityScope(p, "u", "room")
	if len(ids) != 1 || ids[0] != "ta" {
		t.Fatal(ids)
	}
	for _, who := range [][2]string{{"v", "room"}, {"u", ""}} {
		if got, _ := activityScope(p, who[0], who[1]); got == scope {
			t.Fatal("scope reused", who)
		}
	}
	p.Bindings["b"] = domain.PlanBinding{Task: "tb"}
	if got, _ := activityScope(p, "u", "room"); got == scope {
		t.Fatal("grant change retained old cursor")
	}
	for _, raw := range []string{"?", strings.Repeat("a", 1025), activityCursor{Scope: scope, Key: "key"}.encode()} {
		if _, err := parseActivityCursor(raw); err == nil {
			t.Fatal("accepted invalid cursor")
		}
	}
}

func TestProjectPlanActivityPaginationAndLateCommits(t *testing.T) {
	at := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	scope := strings.Repeat("a", 64)
	var events []PlanEvent
	for i := activityLimit + 1; i > 0; i-- {
		events = append(events, PlanEvent{Key: fmt.Sprintf("a:%02d", i), At: at})
	}
	p := activityPage(events, 51, scope, activityCursor{}, false, false)
	head, err := parseActivityCursor(p.Head)
	if err != nil || head.Count != 51 || p.Mode != "latest" || len(p.Events) != 50 {
		t.Fatal(p, err)
	}
	before, err := parseActivityCursor(p.Older)
	if err != nil || before.Key != "a:02" || before.Count != 0 {
		t.Fatal(before, err)
	}
	last := activityPage(events[50:], 0, scope, before, true, false)
	if last.Mode != "older" || last.Older != "" || last.Head != "" || last.Events[0].Key != "a:01" {
		t.Fatal(last)
	}
	fresh := append([]PlanEvent{{Key: "a:52", At: at}}, events[:50]...)
	d := activityPage(fresh, 52, scope, head, false, true)
	if d.Mode != "delta" || d.Added != 1 || len(d.Events) != 1 || d.Events[0].Key != "a:52" {
		t.Fatal(d)
	}
	reconnect := activityPage(fresh, 52, scope, head, false, false)
	if reconnect.Mode != "latest" || reconnect.Added != 1 || len(reconnect.Events) != 50 || reconnect.Older == "" {
		t.Fatal(reconnect)
	}
	for _, tc := range []struct {
		count int
		scope string
	}{{53, scope}, {128, scope}, {52, "changed"}} {
		rebuilt := activityPage(fresh, tc.count, tc.scope, head, false, true)
		if rebuilt.Mode != "reset" || rebuilt.Added != 0 || rebuilt.Older == "" {
			t.Fatal("late commit, overflow or ACL change did not reset")
		}
	}
}
