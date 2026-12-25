package domain

import (
	"strconv"
	"testing"
	"time"
)

func TestProjectManagerIncrementalTimers(t *testing.T) {
	now := time.Date(2026, 12, 15, 21, 30, 0, 0, time.UTC)
	due := now.Add(20 * time.Minute)
	i := WorkforceProgressItem{Task: DelegatedTask{ID: "t", State: DelegationRunning, UpdatedAt: now}, Run: &TaskRun{ID: "r"}, ReminderHours: 4, Commitment: "2026-12-15", Progress: &TaskProgress{RunID: "r", DueAt: &due}}
	f := InspectTask(i, InspectionFact{}, now, 1)
	check := func(want time.Time) {
		t.Helper()
		got := RevisitInspection(i, f, now, 1)
		if got == nil || !got.Equal(want) {
			t.Fatal(got, want)
		}
	}
	check(due.Add(time.Microsecond))
	i.Progress.RunID = "old"
	check(now.Add(150 * time.Minute))
	f.Since = &now
	check(now.Add(time.Hour))
	f.Escalated = true
	check(now.Add(150 * time.Minute))
	i.Commitment = ""
	check(now.Add(4 * time.Hour))
	f.Accepted = true
	if got := RevisitInspection(i, f, now, 1); got != nil {
		t.Fatal(got)
	}
}

func BenchmarkProjectManager10k(b *testing.B) {
	now := time.Date(2026, 12, 15, 21, 30, 0, 0, time.UTC)
	items := make([]WorkforceProgressItem, 10000)
	for j := range items {
		items[j] = WorkforceProgressItem{Task: DelegatedTask{ID: strconv.Itoa(j), State: DelegationRunning, UpdatedAt: now}, Run: &TaskRun{ID: "r"}, ReminderHours: 4, Commitment: "2026-12-16", Health: TaskProgressHealth{Blocked: j%5 == 0}}
	}
	for _, n := range []int{10000, 100} {
		b.Run(strconv.Itoa(n)+"-changed", func(b *testing.B) {
			b.ReportAllocs()
			for range b.N {
				for j := 0; j < n; j++ {
					f := InspectTask(items[j], InspectionFact{}, now, 1)
					if RevisitInspection(items[j], f, now, 1) == nil {
						b.Fatal(j)
					}
				}
			}
		})
	}
}

func TestProjectManagerUTCSlots(t *testing.T) {
	m := DefaultManagerSettings()
	fri := time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC)
	if !m.Valid() {
		t.Fatal(m)
	}
	if next, slots := m.Schedule(fri.AddDate(0, 0, -1), fri); !next.IsZero() || len(slots) > 0 {
		t.Fatal(next, slots)
	}
	m.Enabled = true
	m.Minutes = 240
	next, slots := m.Schedule(fri.AddDate(0, 0, -20), fri.Add(-time.Minute))
	if !next.Equal(fri) || len(slots) != 2 || !slots[0].At.Equal(fri.AddDate(0, 0, -1)) || !slots[1].At.Equal(fri.AddDate(0, 0, -7)) {
		t.Fatal(next, slots)
	}
	next, slots = m.Schedule(fri.Add(-time.Minute), fri.In(time.FixedZone("UTC+8", 28800)))
	if !next.Equal(fri.Add(4*time.Hour)) || len(slots) != 2 || slots[1].Kind != "weekly" || !slots[1].At.Equal(fri) {
		t.Fatal(next, slots)
	}
	if _, slots = m.Schedule(fri, fri.Add(time.Minute)); len(slots) != 0 {
		t.Fatal(slots)
	}
	m.Weekday = 7
	m.Daily = false
	if _, slots = m.Schedule(fri, fri.AddDate(0, 0, 2)); len(slots) != 1 || slots[0].At.Weekday() != time.Sunday {
		t.Fatal(slots)
	}
	for _, change := range []func(*ManagerSettings){func(c *ManagerSettings) { c.Minutes = 0 }, func(c *ManagerSettings) { c.HourUTC = 24 }, func(c *ManagerSettings) { c.Weekday = 8 }, func(c *ManagerSettings) { c.EscalateHours = 721 }, func(c *ManagerSettings) { c.Revision = -1 }} {
		bad := m
		change(&bad)
		if bad.Valid() {
			t.Fatal(bad)
		}
	}
}

func TestProjectManagerRiskLifecycle(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	i := WorkforceProgressItem{Task: DelegatedTask{ID: "a", State: DelegationRunning, UpdatedAt: now}, Run: &TaskRun{ID: "r1"}, Health: TaskProgressHealth{Blocked: true}}
	first := InspectTask(i, InspectionFact{}, now, 2)
	if first.Risk != "blocked" || first.Escalated || first.Since == nil || !first.Active {
		t.Fatal(first)
	}
	if again := InspectTask(i, first, now.Add(time.Hour), 2); again != first {
		t.Fatal("unchanged check rewrote fact", again)
	}
	i.Health = TaskProgressHealth{Overdue: true}
	up := InspectTask(i, first, now.Add(2*time.Hour), 2)
	if !up.Escalated || up.Risk != "overdue" || !up.Since.Equal(now) {
		t.Fatal(up)
	}
	i.Run.ID = "r2"
	if got := InspectTask(i, up, now.Add(3*time.Hour), 2); got.Escalated || got.Since.Equal(now) {
		t.Fatal("old attempt leaked", got)
	}
	i.Task.BusinessState = BusinessDone
	if got := InspectTask(i, up, now.Add(3*time.Hour), 2); got.Risk != "" || !got.Accepted || got.Since != nil {
		t.Fatal(got)
	}
	i.Task.BusinessState = ""
	i.Health = TaskProgressHealth{}
	i.Progress = &TaskProgress{RunID: "r1", Status: "at_risk", Percent: 100}
	if got := InspectTask(i, up, now.Add(4*time.Hour), 2); got.Risk != "" || got.Accepted {
		t.Fatal(got)
	}
}
