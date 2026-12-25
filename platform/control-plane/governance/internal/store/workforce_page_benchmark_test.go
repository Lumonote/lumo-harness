package store

import (
	"context"
	"strconv"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Benchmark the in-process OPA decision accumulator independently of network
// latency. Only page keys and fixed-size counters should survive the scan.
func BenchmarkWorkforceStream(b *testing.B) {
	for _, n := range []int{10_000, 100_000, 1_000_000} {
		b.Run(strconv.Itoa(n), func(b *testing.B) {
			facts := [2]workforceFact{{id: "task-a", kind: "employee", active: true}, {id: "task-b", kind: "agent", risk: true}}
			b.ReportAllocs()
			for b.Loop() {
				p := WorkforceProgressPage{ByWorkerKind: map[string]domain.WorkforceProgressSummary{}}
				ids := make([]string, 0, 51)
				for i := range n {
					ids = p.observeFact(facts[i%2], ids, delegationCursor{}, 50)
				}
				if len(ids) != 51 || p.Summary.Total != n || p.ByWorkerKind["agent"].AtRisk != n/2 {
					b.Fatal("incorrect stream summary or key count")
				}
			}
		})
	}
}

// Set LUMO_TEST_PG_DSN to include the actual SQL summary and first 50 details.
// One in ten tasks has a current run with a checkpoint. Seed in small commits
// outside the timer, in an isolated schema dropped after each sub-benchmark.
func BenchmarkWorkforcePostgres(b *testing.B) {
	for _, n := range []int{10_000, 100_000, 1_000_000} {
		b.Run(strconv.Itoa(n), func(b *testing.B) {
			ctx := context.Background()
			s := seedWorkforcePageFixture(b, n)
			q := WorkforceQuery{Realm: "realm", UserID: "manager", Scope: "all", Admin: true, Limit: 50}
			b.ReportAllocs()
			for b.Loop() {
				page, err := s.ReadWorkforcePage(ctx, q)
				if err != nil || len(page.Items) != 50 || page.Summary.Total != n || page.ByWorkerKind["agent"].AtRisk != n/10 || page.NextCursor == "" {
					b.Fatal(page.Summary, err)
				}
			}
		})
	}
}

// Use the same rows for the benchmark and the opt-in two-page scale test.
func seedWorkforcePageFixture(b testing.TB, n int) *Store {
	b.Helper()
	ctx := context.Background()
	s := taskTestStore(b)
	for start := 1; start <= n; start += 10000 {
		_, err := s.pool.Exec(ctx, `INSERT INTO governance_delegation_tasks
       (id,realm,title,intent,requester_user_id,assignee_user_id,assignee_worker_id,state,created_at)
     SELECT 't'||i,'realm','benchmark','benchmark','manager','employee',CASE WHEN i%2=0 THEN 'agent:b' ELSE 'user:employee' END,
       'RUNNING',now()-i*interval '1 second' FROM generate_series($1::int,$2::int) i`, start, start+9999)
		if err != nil {
			b.Fatal(err)
		}
		_, err = s.pool.Exec(ctx, `INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state)
     SELECT 'r'||i,'realm','t'||i,1,'agent:b','RUNNING' FROM generate_series($1::int,$2::int) i WHERE i%10=0`, start, start+9999)
		if err != nil {
			b.Fatal(err)
		}
		_, err = s.pool.Exec(ctx, `INSERT INTO governance_task_progress(realm,task_id,run_id,revision,payload)
     SELECT 'realm','t'||i,'r'||i,1,jsonb_build_object('status','at_risk','updated_at',now(),'run_id','r'||i)
     FROM generate_series($1::int,$2::int) i WHERE i%10=0`, start, start+9999)
		if err != nil {
			b.Fatal(err)
		}
	}
	if _, err := s.pool.Exec(ctx, `ANALYZE governance_delegation_tasks; ANALYZE governance_progress_heads; ANALYZE governance_task_runs; ANALYZE governance_task_progress`); err != nil {
		b.Fatal(err)
	}
	return s
}
