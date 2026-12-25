package integration_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"github.com/lumo-harness/platform/scheduler/internal/store"
)

func acquireGlobal(t *testing.T, st *store.Store) *domain.Lease {
	t.Helper()
	l, err := st.Acquire(context.Background(), "first", 60000)
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func TestStaleLeaderCannotMigrateOrDeadLetter(t *testing.T) {
	st := newStore(t)
	ctx := context.Background()
	old := acquireGlobal(t, st)
	insertActive(t, st, "running", "RUNNING", "n1", 1, 1, 1)
	insertDispatch(t, st, "running", 1, "n1", false)
	if err := st.Release(ctx, old.Holder); err != nil {
		t.Fatal(err)
	}
	local, err := st.AcquireCluster(ctx, "cn-north", "local", 60000)
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range []*domain.Lease{nil, local, old} {
		if l == old {
			if _, err := st.Acquire(ctx, "next", 60000); err != nil {
				t.Fatal(err)
			}
		}
		var fenced *domain.FencedOutError
		if ok, err := st.DeadLetter(ctx, l, store.DeadLetterRecord{TaskID: "running", Realm: "r1", NodeID: "n1", Attempt: 1}); ok || !errors.As(err, &fenced) {
			t.Fatalf("dead letter %v %v", ok, err)
		}
		if result, err := st.MigrateTask(ctx, l, migrationRecord("running", 1)); result.Applied || !errors.As(err, &fenced) {
			t.Fatalf("migration %+v %v", result, err)
		}
	}
	if taskState(t, st, "running") != "RUNNING" || rowCount(t, st, "SELECT count(*) FROM scheduler_dispatch_outbox") != 1 || rowCount(t, st, "SELECT count(*) FROM scheduler_dead_letters") != 0 || rowCount(t, st, "SELECT count(*) FROM scheduler_task_migrations") != 0 {
		t.Fatal("stale verdict had side effects")
	}
}

func TestCapacityWaiterIsolationAndLocalDrain(t *testing.T) {
	st := newStore(t)
	ctx := context.Background()
	l := acquireGlobal(t, st)
	gpu := domain.Requirement{Key: "gpu"}
	cpu := domain.Requirement{Key: "cpu"}
	task := domain.Task{TaskID: "waiting", Realm: "r1", ClusterID: "c1", WorkerID: "w", Requires: []domain.Requirement{cpu, gpu}}
	if _, err := st.QueueTask(ctx, l, task); err != nil {
		t.Fatal(err)
	}
	if err := st.DeferPending(ctx, task.TaskID, "no-capacity", time.Millisecond, time.Second); err != nil {
		t.Fatal(err)
	}
	if rowCount(t, st, "SELECT count(*) FROM scheduler_queue_fairness WHERE virtual_finish < 0") != 0 {
		t.Fatal("negative virtual service")
	}
	for _, c := range []struct {
		realm, worker string
		caps          []domain.Requirement
		want          bool
	}{
		{"r1", "w", []domain.Requirement{gpu, cpu}, true}, {"r1", "w", []domain.Requirement{cpu}, false}, {"r2", "w", task.Requires, false}, {"r1", "other", task.Requires, false},
	} {
		got, err := st.CapacityWaiterAhead(ctx, domain.Task{TaskID: "second", Realm: c.realm, WorkerID: c.worker, Requires: c.caps})
		if err != nil || got != c.want {
			t.Errorf("case %+v: ahead %v %v", c, got, err)
		}
	}
	for _, cluster := range []string{"", "c2"} {
		if _, err := st.QueueTask(ctx, l, domain.Task{TaskID: "other-" + cluster, Realm: "r1", ClusterID: cluster}); err != nil {
			t.Fatal(err)
		}
	}
	local, err := st.AcquireCluster(ctx, "c1", "local", 60000)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.TakePending(ctx, local, 5, time.Second); !errors.Is(err, domain.ErrGlobalLeaderActive) {
		t.Fatalf("expected active leader fence: %v", err)
	}
	if err := st.Release(ctx, l.Holder); err != nil {
		t.Fatal(err)
	}
	if err := st.WakePending(ctx, []string{task.TaskID}); err != nil {
		t.Fatal(err)
	}
	pending, err := st.TakePending(ctx, local, 5, time.Second)
	if err != nil || len(pending) != 1 || pending[0].TaskID != task.TaskID {
		t.Fatalf("local drain %+v %v", pending, err)
	}
	if rowCount(t, st, "SELECT count(*) FROM scheduler_tasks WHERE cluster_id<>'c1' AND schedule_checks<>0") != 0 {
		t.Fatal("touched nonlocal tasks")
	}
}
