package integration_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"github.com/lumo-harness/platform/scheduler/internal/store"
)

func adapterNode() domain.Node {
	return domain.Node{NodeID: "adapter-node", Realm: "r1", Capacity: 20, Capabilities: []string{"adapter.custom.v1", "adapter.custom.v1.webSearch"}, AdapterLimits: map[string]domain.AdapterLimit{"custom.v1": {RequestsPerMinute: 2, ConcurrentSessions: 1, ExpiresAt: time.Now().Add(time.Minute)}}}
}
func adapterTask(id string) domain.Task {
	return domain.Task{TaskID: id, Realm: "r1", Requires: []domain.Requirement{{Key: "adapter.custom.v1"}, {Key: "adapter.custom.v1.webSearch"}}}
}
func requireNoCapacity(t *testing.T, err error) {
	t.Helper()
	var no *domain.NoCapacityError
	if !errors.As(err, &no) {
		t.Fatalf("expected capacity rejection: %v", err)
	}
}

func TestAdapterSharedConcurrencyRPMAndReplay(t *testing.T) {
	st := newStore(t)
	ctx := context.Background()
	node := adapterNode()
	if err := st.SyncNodeSnapshot(ctx, node); err != nil {
		t.Fatal(err)
	}
	second, err := store.New(ctx, testDSN(t))
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	lease, err := st.Acquire(ctx, "adapter-test", 30000)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan domain.Placement, 12)
	failures := make(chan error, 12)
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			db := st
			if i%2 == 1 {
				db = second
			}
			p, err := db.PlaceTask(ctx, lease, adapterTask(fmt.Sprintf("adapter-%d", i)), node.NodeID)
			if err != nil {
				failures <- err
			} else {
				results <- p
			}
		}(i)
	}
	wg.Wait()
	close(results)
	close(failures)
	if len(results) != 1 {
		t.Fatalf("cross-replica concurrency admitted %d", len(results))
	}
	for err := range failures {
		requireNoCapacity(t, err)
	}
	placed := <-results
	if _, err := second.PlaceTask(ctx, lease, adapterTask(placed.TaskID), node.NodeID); err != nil {
		t.Fatal("replay", err)
	}
	if n := rowCount(t, st, `SELECT count(*) FROM scheduler_adapter_admissions`); n != 1 {
		t.Fatal("duplicate requirements/replay charged twice", n)
	}
	if _, err := st.CompleteTask(ctx, placed.TaskID, domain.StateCompleted); err != nil {
		t.Fatal(err)
	}
	if _, err := second.PlaceTask(ctx, lease, adapterTask("next"), node.NodeID); err != nil {
		t.Fatal("terminal should release concurrency", err)
	}
	if _, err := second.CompleteTask(ctx, "next", domain.StateCompleted); err != nil {
		t.Fatal(err)
	}
	_, err = st.PlaceTask(ctx, lease, adapterTask("rpm-blocked"), node.NodeID)
	requireNoCapacity(t, err)
	status, err := second.AdapterCapacityStatus(ctx, "r1", []domain.Node{node})
	if err != nil || len(status) != 1 {
		t.Fatal(status, err)
	}
	if status[0].Ready || status[0].ActiveSessions != 0 || status[0].RequestsLastMinute != 2 || status[0].RetryAt == nil {
		t.Fatal(status)
	}
	hidden, err := second.AdapterCapacityStatus(ctx, "other", []domain.Node{node})
	if err != nil || len(hidden) != 0 {
		t.Fatal("realm leaked", hidden, err)
	}
	if _, err := st.Pool().Exec(ctx, `UPDATE scheduler_adapter_admissions SET admitted_at=clock_timestamp()-interval '61 seconds'`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.PlaceTask(ctx, lease, adapterTask("rpm-resumed"), node.NodeID); err != nil {
		t.Fatal("sliding window should recover", err)
	}
}

func TestAdapterAdmissionRollsBackAndRejectsExpiredOrUnproven(t *testing.T) {
	st := newStore(t)
	ctx := context.Background()
	node := adapterNode()
	if err := st.SyncNodeSnapshot(ctx, node); err != nil {
		t.Fatal(err)
	}
	lease, err := st.Acquire(ctx, "rollback-test", 30000)
	if err != nil {
		t.Fatal(err)
	}
	bad, err := store.NewWithSink(ctx, testDSN(t), failingSink{})
	if err != nil {
		t.Fatal(err)
	}
	defer bad.Close()
	if _, err = bad.PlaceTask(ctx, lease, adapterTask("failed-dispatch"), node.NodeID); err == nil {
		t.Fatal("expected dispatch error")
	}
	if n := rowCount(t, st, `SELECT count(*) FROM scheduler_adapter_admissions`); n != 0 {
		t.Fatal("rollback leaked quota", n)
	}
	expired := node.AdapterLimits["custom.v1"]
	expired.ExpiresAt = time.Now().Add(-time.Minute)
	node.AdapterLimits["custom.v1"] = expired
	if err := st.SyncNodeSnapshot(ctx, node); err != nil {
		t.Fatal(err)
	}
	_, err = st.PlaceTask(ctx, lease, adapterTask("expired"), node.NodeID)
	requireNoCapacity(t, err)
	node.AdapterLimits = nil
	if err := st.SyncNodeSnapshot(ctx, node); err != nil {
		t.Fatal(err)
	}
	_, err = st.PlaceTask(ctx, lease, adapterTask("unproven"), node.NodeID)
	requireNoCapacity(t, err)
}

func TestRequiredNodeSurvivesQueueAndRejectsRebinding(t *testing.T) {
	st := newStore(t)
	ctx := context.Background()
	nodeN1(t, st)
	lease, err := st.Acquire(ctx, "pin-test", 30000)
	if err != nil {
		t.Fatal(err)
	}
	task := domain.Task{TaskID: "pinned", Realm: "r1", RequiredNodeID: "original"}
	if _, err := st.QueueTask(ctx, lease, task); err != nil {
		t.Fatal(err)
	}
	pending, err := st.TakePending(ctx, lease, 5, time.Second)
	if err != nil || len(pending) != 1 || pending[0].RequiredNodeID != "original" {
		t.Fatal(pending, err)
	}
	_, err = st.PlaceTask(ctx, lease, pending[0], "N1")
	requireNoCapacity(t, err)
	changed := task
	changed.RequiredNodeID = ""
	if _, err := st.ExistingPlacement(ctx, changed); !errors.Is(err, store.ErrTaskIdentityConflict) {
		t.Fatal("replay changed binding", err)
	}
	if _, err := st.QueueTask(ctx, lease, changed); !errors.Is(err, store.ErrTaskIdentityConflict) {
		t.Fatal("queue changed binding", err)
	}
	if _, err := st.PlaceTask(ctx, lease, changed, "N1"); !errors.Is(err, store.ErrTaskIdentityConflict) {
		t.Fatal("placement changed binding", err)
	}
	if err := st.SyncNodeSnapshot(ctx, domain.Node{NodeID: "original", Realm: "r1", ClusterID: "c1", Capacity: 2}); err != nil {
		t.Fatal(err)
	}
	placed, err := st.PlaceTask(ctx, lease, pending[0], "original")
	if err != nil || placed.NodeID != "original" {
		t.Fatal(placed, err)
	}
	migrations, err := st.MigratableActiveTasks(ctx, []string{"c1"})
	if err != nil || len(migrations) != 0 {
		t.Fatal("pinned session is not migratable", migrations, err)
	}
	migrated, err := st.MigrateTask(ctx, lease, store.MigrationRecord{TaskID: task.TaskID, Realm: "r1", Attempt: placed.Attempt, FromNodeID: "original", FromClusterID: "c1"})
	if err != nil || migrated.Applied {
		t.Fatal("direct migration bypass", migrated, err)
	}
}
