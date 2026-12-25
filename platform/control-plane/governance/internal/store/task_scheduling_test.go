package store

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func seedScheduledTask(t *testing.T, s *Store, id string) domain.TaskRun {
	t.Helper()
	run := domain.TaskRun{ID: id + "-run-1", SchedulerTaskID: id + "-run-1", WorkerID: "user:employee", State: domain.DelegationQueued}
	_, stored, err := s.CreateDelegatedTaskWithRun(context.Background(), domain.DelegatedTask{
		ID: id, Realm: "realm", Title: id, Intent: "produce " + id, RequesterUserID: "manager",
		AssigneeUserID: "employee", AssigneeWorkerID: run.WorkerID, SchedulerTaskID: run.ID,
		State: domain.DelegationQueued, BusinessState: domain.BusinessAssigned,
	}, run)
	if err != nil {
		t.Fatal(err)
	}
	return stored
}

func claimScheduledRun(t *testing.T, s *Store, id string) PendingRun {
	t.Helper()
	items, err := s.ClaimRunSchedules(context.Background(), 32)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.RunID == id {
			return item
		}
	}
	t.Fatalf("missing claim for %s", id)
	return PendingRun{}
}

func TestSchedulingOutboxAndMonotonicPlacement(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	run := seedScheduledTask(t, s, "scheduled")
	pending, err := s.ClaimRunSchedules(ctx, 4)
	if err != nil || len(pending) != 1 || pending[0].RunID != run.ID {
		t.Fatalf("missing durable schedule: %#v, %v", pending, err)
	}
	if err := s.DeferRunSchedule(ctx, pending[0], "scheduler offline"); err != nil {
		t.Fatal(err)
	}
	if pending, err := s.ClaimRunSchedules(ctx, 4); err != nil || len(pending) != 0 {
		t.Fatalf("delivery backoff not applied: %#v, %v", pending, err)
	}
	if stats, err := s.RunDeliveryBacklog(ctx); err != nil || stats.Deferred != 1 || stats.Pending != 1 || stats.Expired != 0 {
		t.Fatal("deferred backlog", stats, err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE governance_task_scheduling SET next_attempt_at=now()`); err != nil {
		t.Fatal(err)
	}
	retry := claimScheduledRun(t, s, run.ID)
	if retry.Attempts != 2 || retry.token == pending[0].token {
		t.Fatal("retry did not rotate lease")
	}
	if err := s.RecordRunPlacement(ctx, retry, domain.DelegationAssigned, "device-a"); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordRunPlacement(ctx, pending[0], domain.DelegationQueued, ""); !errors.Is(err, ErrDeliveryLeaseLost) {
		t.Fatal("late ack was not fenced", err)
	}
	if stats, err := s.RunDeliveryBacklog(ctx); err != nil || stats != (RunDeliveryBacklog{}) {
		t.Fatal("backlog not cleared", stats, err)
	}
	task, err := s.GetDelegationTask(ctx, "realm", run.TaskID)
	if err != nil || task.State != domain.DelegationAssigned || task.AssignedNodeID != "device-a" {
		t.Fatalf("late queued response regressed task: %#v, %v", task, err)
	}
	stored, err := s.GetTaskRun(ctx, "realm", run.ID)
	if err != nil || stored.State != task.State || stored.AssignedNodeID != task.AssignedNodeID {
		t.Fatalf("run projection differs: %#v, %v", stored, err)
	}
	var delivered bool
	if err := s.pool.QueryRow(ctx, `SELECT delivered_at IS NOT NULL FROM governance_task_scheduling WHERE run_id=$1`, run.ID).Scan(&delivered); err != nil || !delivered {
		t.Fatalf("placement was not acknowledged: %v", err)
	}
}

func TestConcurrentRetryHasOneDurableRunAndIgnoresOldPlacement(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	first := seedScheduledTask(t, s, "scheduled")
	claim := claimScheduledRun(t, s, first.ID)
	if _, err := s.RecordTaskResult(ctx, "realm", domain.TaskResult{TaskID: first.TaskID, RunID: first.ID,
		State: domain.DelegationFailed, NodeID: "device-a", SessionRef: "old-session", Summary: "failed"}, "runtime"); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var accepted atomic.Int32
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id := fmt.Sprintf("retry-%d", i)
			_, err := s.CreateNextTaskRun(ctx, "realm", first.TaskID, domain.TaskRun{
				ID: id, SchedulerTaskID: id, WorkerID: first.WorkerID, State: domain.DelegationQueued,
			})
			if err == nil {
				accepted.Add(1)
			} else if !errors.Is(err, ErrConflict) {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if accepted.Load() != 1 {
		t.Fatalf("concurrent retries allocated %d active runs", accepted.Load())
	}
	if err := s.RecordRunPlacement(ctx, claim, domain.DelegationAssigned, "old-node"); err != nil {
		t.Fatal(err)
	}
	task, err := s.GetDelegationTask(ctx, "realm", first.TaskID)
	if err != nil || task.State != domain.DelegationQueued || task.AssignedNodeID != "" || task.SchedulerTaskID == first.ID {
		t.Fatalf("old placement changed new run: %#v, %v", task, err)
	}
	pending, err := s.ClaimRunSchedules(ctx, 4)
	if err != nil || len(pending) != 1 || pending[0].RunID != task.SchedulerTaskID {
		t.Fatalf("retry schedule lost or duplicated: %#v, %v", pending, err)
	}
}

func TestRunSchedulingDeliveryBackoff(t *testing.T) {
	for _, sample := range []struct {
		attempt int
		ceiling time.Duration
	}{
		{1, 5 * time.Second}, {2, 10 * time.Second}, {6, 160 * time.Second}, {7, 5 * time.Minute}, {10000, 5 * time.Minute},
	} {
		for range 32 {
			d := deliveryBackoff(sample.attempt)
			if d < sample.ceiling/2 || d >= sample.ceiling {
				t.Fatalf("attempt %d delayed %s", sample.attempt, d)
			}
		}
	}
}

func TestRunSchedulingLeaseRecoveryAcrossReplicas(t *testing.T) {
	ctx := context.Background()
	s := taskTestStore(t)
	run := seedScheduledTask(t, s, "recover")
	var group sync.WaitGroup
	claims := make(chan PendingRun, 8)
	for range 8 {
		group.Add(1)
		go func() {
			defer group.Done()
			items, err := s.ClaimRunSchedules(ctx, 1)
			if err != nil {
				t.Error(err)
				return
			}
			for _, item := range items {
				claims <- item
			}
		}()
	}
	group.Wait()
	close(claims)
	if len(claims) != 1 {
		t.Fatalf("got %d concurrent owners", len(claims))
	}
	expired := <-claims
	if _, err := s.pool.Exec(ctx, `UPDATE governance_task_scheduling SET lease_until=now()-interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	if stats, err := s.RunDeliveryBacklog(ctx); err != nil || stats.Expired != 1 || stats.Pending != 1 {
		t.Fatal(stats, err)
	}
	if err := s.RecordRunPlacement(ctx, expired, domain.DelegationAssigned, "stale"); !errors.Is(err, ErrDeliveryLeaseLost) {
		t.Fatal("expired placement", err)
	}
	next := claimScheduledRun(t, s, run.ID)
	if next.token == expired.token || next.Attempts != 2 {
		t.Fatal("lease not rotated")
	}
	forged := next
	forged.Realm = "other"
	for _, bad := range []PendingRun{expired, forged} {
		if err := s.RecordRunPlacement(ctx, bad, domain.DelegationAssigned, "stale"); !errors.Is(err, ErrDeliveryLeaseLost) {
			t.Fatal("stale placement", err)
		}
		if err := s.DeferRunSchedule(ctx, bad, "stale"); !errors.Is(err, ErrDeliveryLeaseLost) {
			t.Fatal("stale retry", err)
		}
	}
	task, err := s.GetDelegationTask(ctx, run.Realm, run.TaskID)
	if err != nil || task.AssignedNodeID != "" || task.State != "QUEUED" {
		t.Fatal("lost lease changed task", task, err)
	}
	current, err := s.GetTaskRun(ctx, run.Realm, run.ID)
	if err != nil || current.AssignedNodeID != "" || current.State != "QUEUED" {
		t.Fatal("lost lease changed run", current, err)
	}
	if err := s.RecordRunPlacement(ctx, next, domain.DelegationAssigned, "correct"); err != nil {
		t.Fatal(err)
	}
	if err := s.DeferRunSchedule(ctx, next, "after success"); !errors.Is(err, ErrDeliveryLeaseLost) {
		t.Fatal("late retry rewrote ack", err)
	}
}

func TestRunSchedulingFairClaimWindow(t *testing.T) {
	ctx := context.Background()
	s := taskTestStore(t)
	for _, id := range []string{"a1", "a2", "a3", "b1"} {
		seedScheduledTask(t, s, id)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE governance_delegation_tasks SET project_id=left(id,1);
		UPDATE governance_task_scheduling SET next_attempt_at=now()`); err != nil {
		t.Fatal(err)
	}
	items, err := s.ClaimRunSchedules(ctx, 2)
	if err != nil || len(items) != 2 || items[0].RunID[0] == items[1].RunID[0] {
		t.Fatal("unfair batch", items, err)
	}
}

// A new tenant must not wait behind an arbitrarily deep ready queue, even
// when congestion reduces admission to a single delivery lane.
func TestRunSchedulingRotatesRealmsBeyondCandidateWindow(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	if _, err := s.pool.Exec(ctx, `
 INSERT INTO governance_delegation_tasks(id,realm,title,intent,requester_user_id,assignee_user_id,state)
 SELECT 'task'||n,CASE WHEN n<=180 THEN 'large' ELSE 'small' END,'task','intent','manager','employee','QUEUED' FROM generate_series(1,182) n;
 INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state)
 SELECT 'run-'||id,realm,id,1,'user:employee','QUEUED' FROM governance_delegation_tasks;
 INSERT INTO governance_task_scheduling(run_id,realm,next_attempt_at)
 SELECT id,realm,now()-CASE WHEN realm='large' THEN interval '1 hour' ELSE interval '1 minute' END FROM governance_task_runs`); err != nil {
		t.Fatal(err)
	}
	for _, realm := range []string{"large", "small", "large", "small"} {
		got, err := s.ClaimRunSchedules(ctx, 1)
		if err != nil || len(got) != 1 || got[0].Realm != realm {
			t.Fatalf("expected realm %s, got %+v err %v", realm, got, err)
		}
	}
}

func TestRunSchedulingNotifications(t *testing.T) {
	s := taskTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wake := make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() { done <- s.ListenRunSchedules(ctx, wake) }()
	wait := func() {
		t.Helper()
		select {
		case <-wake:
		case err := <-done:
			t.Fatal("notification listener failed", err)
		case <-ctx.Done():
			t.Fatal("notification timeout")
		}
	}
	wait() // LISTEN is active before committing the next insert.
	run := seedScheduledTask(t, s, "notify")
	wait()
	if claim := claimScheduledRun(t, s, run.ID); claim.RunID != run.ID {
		t.Fatal("notified without durable run")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal("listener cancellation", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("listener survived cancellation")
	}
}
