package server

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
	"github.com/lumo-harness/platform/observability"
)

// RunScheduling retries only delivery of a durable Run. Explicit retry or
// reassignment creates a different run id, including after uncertain HTTP I/O.
//
// The guard is the declared intent, not the derived gate: this loop is a
// recovery mechanism, and stopping it while the cluster is degraded would stop
// it exactly when the scheduler it delivers to is missing.
func (s *Server) RunScheduling(ctx context.Context) {
	if !domain.IntentIsCluster(s.cfg.DeploymentMode, s.cfg.ClusterStatus) || strings.TrimSpace(s.cfg.SchedulerURL) == "" {
		return
	}
	var wg sync.WaitGroup
	for _, run := range []func(context.Context){s.runProjectManager, s.runPlans, s.observeRunDelivery} {
		wg.Add(1)
		go func() { defer wg.Done(); run(ctx) }()
	}
	defer wg.Wait()

	const parallel = 4
	// Fill freed slots immediately while there is a backlog. One slow request
	// must not hold the other three lanes or let claims expire in a local queue.
	finished := make(chan struct{}, parallel)
	poll := time.NewTicker(2 * time.Second)
	defer poll.Stop()
	active, refill := 0, true
	for ctx.Err() == nil {
		if free := parallel - active; free > 0 && refill {
			claimCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			pending, err := s.store.ClaimRunSchedules(claimCtx, free)
			cancel()
			if err != nil && ctx.Err() == nil {
				s.log.Warn("claim pending run schedules", "err", err)
			}
			refill = err == nil && len(pending) == free
			for _, item := range pending {
				active++
				wg.Add(1)
				go func() {
					defer wg.Done()
					s.deliverRun(ctx, item)
					finished <- struct{}{}
				}()
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-poll.C:
			refill = true
		case <-finished:
			active--
		}
	}
}

func (s *Server) deliverRun(ctx context.Context, item store.PendingRun) {
	// The two Scheduler requests can take 30s + 10s. Leave time for the
	// receipt or failure write before the 60s lease expires.
	send, cancel := context.WithTimeout(ctx, 45*time.Second)
	err := s.scheduleRun(send, item)
	cancel()
	if err == nil || ctx.Err() != nil || errors.Is(err, store.ErrDeliveryLeaseLost) {
		return
	}
	s.log.Warn("run scheduling deferred", "run_id", item.RunID, "delivery_attempt", item.Attempts, "err", err)
	deferCtx, finish := context.WithTimeout(ctx, 5*time.Second)
	defer finish()
	if e := s.store.DeferRunSchedule(deferCtx, item, err.Error()); e != nil && ctx.Err() == nil && !errors.Is(e, store.ErrDeliveryLeaseLost) {
		s.log.Warn("persist schedule delivery error", "run_id", item.RunID, "err", e)
	}
}

func (s *Server) observeRunDelivery(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	var alerted bool
	for ctx.Err() == nil {
		query, cancel := context.WithTimeout(ctx, 5*time.Second)
		stats, err := s.store.RunDeliveryBacklog(query)
		cancel()
		if err == nil {
			observability.SetGauge("lumo_governance_delivery_pending", float64(stats.Pending))
			observability.SetGauge("lumo_governance_delivery_deferred", float64(stats.Deferred))
			observability.SetGauge("lumo_governance_delivery_expired_leases", float64(stats.Expired))
			observability.SetGauge("lumo_governance_delivery_oldest_seconds", stats.OldestSeconds)
			stalled := stats.OldestSeconds >= 300 || stats.Expired > 0
			if stalled && !alerted {
				s.log.Warn("run delivery backlog stalled", "pending", stats.Pending, "oldest_seconds", stats.OldestSeconds, "expired_leases", stats.Expired)
			} else if !stalled && alerted {
				s.log.Info("run delivery backlog recovered", "pending", stats.Pending)
			}
			alerted = stalled
		} else if ctx.Err() == nil {
			s.log.Warn("read run delivery backlog", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func runSchedule(task domain.DelegatedTask, avoid string) (*delegationSchedule, error) {
	schedule, err := scheduleFromTask(task)
	if err != nil || avoid == "" {
		return schedule, err
	}
	if schedule == nil {
		schedule = &delegationSchedule{}
	}
	if !slices.Contains(schedule.AvoidNodes, avoid) {
		schedule.AvoidNodes = append(schedule.AvoidNodes, avoid)
	}
	return schedule, nil
}

func (s *Server) scheduleRun(ctx context.Context, item store.PendingRun) error {
	realm, runID := item.Realm, item.RunID
	run, err := s.store.GetTaskRun(ctx, realm, runID)
	if err != nil {
		return err
	}
	task, err := s.store.GetDelegationTask(ctx, realm, run.TaskID)
	if err != nil {
		return err
	}
	// A callback or a cancel can win after Scheduler accepted a previous RPC
	// whose response was lost. Do not resubmit an already executing/stopping
	// attempt merely because it still owns capacity.
	if run.State != domain.DelegationQueued || task.State != domain.DelegationQueued ||
		task.SchedulerTaskID != run.ID || run.SchedulerTaskID != run.ID {
		return s.store.RecordRunPlacement(ctx, item, run.State, run.AssignedNodeID)
	}
	schedule, err := runSchedule(task, item.AvoidNodeID)
	if err != nil {
		return err
	}
	placement, err := s.placeRun(ctx, realm, run.ID, schedule, task)
	if err != nil {
		return err
	}
	return s.store.RecordRunPlacement(ctx, item, placement.State, placement.NodeID)
}
