package store

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestProjectManagerSchema(t *testing.T) {
	raw, err := os.ReadFile("../../../../deploy/migrations/064_project_operations.sql")
	if err != nil || string(raw) != projectOperationsDDL {
		t.Fatal("deployment migration differs from startup schema", err)
	}
}

func TestProjectPlanReservationAcrossReplicas(t *testing.T) {
	s := taskTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,active,spec)
 SELECT id,'realm',id,'manager','room','draft',true,'{"parallel":1}' FROM unnest(ARRAY['a','b']) AS projects(id)`); err != nil {
		t.Fatal(err)
	}
	workers := []domain.DelegationCandidate{{WorkerID: "user:employee", WorkerKind: domain.WorkerHuman, Eligible: true}}
	limits := map[string]int{"user:employee": 1}
	type claim struct {
		plan domain.ProjectPlan
		err  error
	}
	results := make(chan claim, 2)
	for _, id := range []string{"a", "b"} {
		p := domain.ProjectPlan{ID: id, Realm: "realm", Project: id, Revision: 1, Spec: domain.PlanSpec{Parallel: 1}}
		go func() {
			_, err := New(s.pool).ReservePlanWorker(ctx, &p, "node", p.ID, workers, limits)
			results <- claim{p, err}
		}()
	}
	a, b := <-results, <-results
	if a.err != nil {
		a, b = b, a
	}
	if a.err != nil || !errors.Is(b.err, ErrPlanCapacity) {
		t.Fatal(a.err, b.err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE governance_plan_reservations SET expires_at=now()-interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReservePlanWorker(ctx, &a.plan, "node", "replacement", workers, limits); err != nil {
		t.Fatal(err)
	}
	if err := s.ReleasePlanWorker(ctx, "realm", a.plan.ID); err != nil {
		t.Fatal(err)
	}
	consume := func(p domain.ProjectPlan, token string) error {
		return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error { return consumePlanWorker(ctx, tx, p, "node", "user:employee", token) })
	}
	stale := a.plan
	stale.Revision++
	if !errors.Is(consume(a.plan, a.plan.ID), ErrConflict) || !errors.Is(consume(stale, "replacement"), ErrConflict) {
		t.Fatal("accepted stale reservation")
	}
	if err := consume(a.plan, "replacement"); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(consume(a.plan, "replacement"), ErrConflict) {
		t.Fatal("replayed reservation")
	}
	if _, err := s.ReservePlanWorker(ctx, &b.plan, "node", "next", workers, limits); err != nil {
		t.Fatal(err)
	}
}

func TestProjectPlanLiveCapacity(t *testing.T) {
	workers := []domain.DelegationCandidate{{WorkerID: "x", Eligible: false, Score: 90}, {WorkerID: "a", Eligible: true, Score: 70}, {WorkerID: "b", Eligible: true, Score: 70}, {WorkerID: "agent:c", WorkerKind: domain.WorkerAgent, Eligible: true, Score: 60}}
	limits := map[string]int{"a": 3, "b": 3, "agent:c": 10}
	for _, test := range []struct{ a, b, c, want int }{{1, 0, 0, 2}, {1, 1, 0, 1}, {3, 2, 0, 2}, {3, 3, 8, 3}, {3, 3, 9, -1}} {
		if idx := chooseWorker(workers, map[string]int{"a": test.a, "b": test.b, "agent:c": test.c}, limits); idx != test.want {
			t.Fatal(idx, test)
		}
	}
}

func TestProjectManagerInboxEscalation(t *testing.T) {
	items := []domain.WorkforceProgressItem{{Task: domain.DelegatedTask{ID: "t", State: domain.DelegationRunning}, Health: domain.TaskProgressHealth{Blocked: true}}}
	first := InboxEntries(items, "lead")[0]
	alerts := map[string]time.Time{"t": time.Now()}
	up := InboxWithEscalations(items, "lead", alerts)[0]
	if !up.Escalated || !up.Urgent || first.Revision == up.Revision || up.Revision != InboxWithEscalations(items, "lead", alerts)[0].Revision {
		t.Fatal(first, up)
	}
	items[0].Task.BusinessState = domain.BusinessDone
	if len(InboxWithEscalations(items, "lead", alerts)) != 0 {
		t.Fatal("accepted work must not escalate")
	}
}
