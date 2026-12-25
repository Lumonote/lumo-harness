package store

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestProjectPlanHumanWorkloadMatchesReservations(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	for _, id := range []string{"legacy", "agent", "closed"} {
		seedScheduledTask(t, s, id)
	}
	if _, err := s.pool.Exec(ctx, `
		UPDATE governance_delegation_tasks SET project_id='elsewhere',assignee_worker_id=NULL WHERE id='legacy';
		UPDATE governance_delegation_tasks SET assignee_worker_id='agent:a' WHERE id='agent';
		UPDATE governance_delegation_tasks SET state='COMPLETED' WHERE id='closed';
		INSERT INTO governance_user_tags(realm,user_id,tag) VALUES ('realm','employee','b'),('realm','employee','a');
		INSERT INTO governance_dispatch_outcomes(id,realm,task_id,run_id,worker_id,outcome,created_by) VALUES
		  ('one','realm','closed','closed-run-1','user:employee','ACCEPTED','manager'),
		  ('two','realm','closed','closed-run-1','user:employee','REWORKED','manager');
		INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,active,spec) VALUES
		  ('a','realm','a','manager','room','draft',true,'{"parallel":2,"person_limit":2}'),
		  ('b','realm','b','manager','room','draft',true,'{"parallel":2,"person_limit":2}'),
		  ('c','other','c','manager','room','draft',true,'{"parallel":2,"person_limit":2}');
		INSERT INTO governance_plan_reservations(realm,worker_id,plan_id,node_id,rev,token,expires_at) VALUES
		  ('realm','user:employee','a','expired',1,'old',now()-interval '5 seconds'),
		  ('other','user:employee','c','foreign',1,'foreign',now()+interval '1 hour')`); err != nil {
		t.Fatal(err)
	}
	check := func(want int) {
		t.Helper()
		facts, err := s.humanWorkloads(ctx, "realm", []domain.User{{ID: "employee"}, {ID: "manager"}})
		if err != nil {
			t.Fatal(err)
		}
		e, m := facts["user:employee"], facts["user:manager"]
		if len(facts) != 2 || e.active != want || !slices.Equal(e.tags, []string{"a", "b"}) || e.confidence != 0.4 || e.quality != 0.5 || m.active != 0 || m.confidence != 0 || m.quality != 0.5 {
			t.Fatal("incorrect human workload", facts)
		}
	}
	check(1)
	claim := func(id string) error {
		p := domain.ProjectPlan{ID: id, Realm: "realm", Project: id, Revision: 1, Spec: domain.PlanSpec{Parallel: 10}}
		candidates := []domain.DelegationCandidate{{WorkerID: "user:employee", WorkerKind: domain.WorkerHuman, Eligible: true}}
		_, err := s.ReservePlanWorker(ctx, &p, "node", id, candidates, map[string]int{"user:employee": 10})
		return err
	}
	if err := claim("a"); err != nil {
		t.Fatal(err)
	}
	check(2)
	if err := claim("b"); !errors.Is(err, ErrPlanCapacity) {
		t.Fatal("ignored stored human limit", err)
	}
	if err := s.ReleasePlanWorker(ctx, "realm", "a"); err != nil {
		t.Fatal(err)
	}
	check(1)
	if err := claim("b"); err != nil {
		t.Fatal(err)
	}
	check(2)
}
