package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Hold four HTTP submissions open, then free only one. The fifth run must
// start in that slot without waiting for the other three RPCs to return.
func TestRunSchedulingBoundedRefillAndShutdown(t *testing.T) {
	st, _ := receiptHTTPStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	entered := make(chan string, 8)
	release := make(chan struct{}, 5)
	var inFlight atomic.Int32
	scheduler := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { inFlight.Add(-1) }()
		if inFlight.Add(1) > 4 {
			t.Error("exceeded delivery concurrency")
		}
		var body struct {
			ID string `json:"task_id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.ID == "" || r.Header.Get("X-Lumo-Realm") != "r1" {
			t.Error("bad placement request", err)
			w.WriteHeader(400)
			return
		}
		select {
		case entered <- body.ID:
		case <-ctx.Done():
			return
		}
		select {
		case <-release:
		case <-ctx.Done():
			return
		}
		w.WriteHeader(http.StatusAccepted)
		fmt.Fprint(w, `{"state":"PENDING"}`)
	}))
	defer scheduler.Close()
	s, err := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), SchedulerURL: scheduler.URL}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 5 {
		id := fmt.Sprintf("batch-%d", i)
		run := domain.TaskRun{ID: id, WorkerID: "user:worker", State: domain.DelegationQueued, SchedulerTaskID: id}
		if _, _, err := st.CreateDelegatedTaskWithRun(ctx, domain.DelegatedTask{
			ID: id, Realm: "r1", Title: id, Intent: "report", RequesterUserID: "u1", AssigneeUserID: "worker",
			AssigneeWorkerID: run.WorkerID, SchedulerTaskID: id, State: run.State, BusinessState: domain.BusinessAssigned,
		}, run); err != nil {
			t.Fatal(err)
		}
	}
	done := make(chan struct{})
	go func() { defer close(done); s.RunScheduling(ctx) }()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("delivery failed to drain")
		}
	}()
	seen := map[string]bool{}
	for i := range 5 {
		if i == 4 {
			if len(entered) > 0 || inFlight.Load() != 4 {
				t.Fatal("incorrect active RPC count", inFlight.Load())
			}
			release <- struct{}{}
		}
		select {
		case id := <-entered:
			if seen[id] {
				t.Fatal("duplicate submission", id)
			}
			seen[id] = true
		case <-ctx.Done():
			t.Fatal("delivery slots not filled", seen)
		}
	}
	close(release)
	for {
		stats, err := st.RunDeliveryBacklog(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if stats.Pending == 0 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("unacknowledged", stats)
		case <-time.After(25 * time.Millisecond):
		}
	}
}

func TestRunSchedulingDoesNotResubmitStoppingAttempt(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx := context.Background()
	run := domain.TaskRun{ID: "queued", WorkerID: "user:worker", State: domain.DelegationQueued, SchedulerTaskID: "queued"}
	if _, _, err := st.CreateDelegatedTaskWithRun(ctx, domain.DelegatedTask{
		ID: "task", Realm: "r1", Title: "task", Intent: "report", RequesterUserID: "u1", AssigneeUserID: "worker",
		AssigneeWorkerID: run.WorkerID, SchedulerTaskID: run.ID, State: run.State, BusinessState: domain.BusinessAssigned,
	}, run); err != nil {
		t.Fatal(err)
	}
	items, err := st.ClaimRunSchedules(ctx, 1)
	if err != nil || len(items) != 1 {
		t.Fatal(items, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE governance_task_runs SET state='CANCELLING'; UPDATE governance_delegation_tasks SET state='CANCELLING'`); err != nil {
		t.Fatal(err)
	}
	scheduler := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("stopping task was re-submitted")
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer scheduler.Close()
	s, err := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), SchedulerURL: scheduler.URL}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.scheduleRun(ctx, items[0]); err != nil {
		t.Fatal(err)
	}
	if stats, err := st.RunDeliveryBacklog(ctx); err != nil || stats.Pending != 0 {
		t.Fatal(stats, err)
	}
	if task, err := st.GetDelegationTask(ctx, "r1", "task"); err != nil || task.State != domain.DelegationCancelling {
		t.Fatal(task, err)
	}
}
