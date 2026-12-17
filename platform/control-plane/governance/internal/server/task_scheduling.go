package server

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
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
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	planCtx, cancelPlans := context.WithCancel(ctx)
	plansDone := make(chan struct{})
	managerDone := make(chan struct{})
	go func() { defer close(managerDone); s.runProjectManager(planCtx) }()
	go func() { defer close(plansDone); s.runPlans(planCtx) }()
	defer func() { cancelPlans(); <-plansDone; <-managerDone }()
	for {
		pending, err := s.store.PendingRunSchedules(ctx)
		if err != nil && ctx.Err() == nil {
			s.log.Warn("read pending run schedules", "err", err)
		}
		for _, item := range pending {
			if ctx.Err() != nil {
				return
			}
			if err := s.scheduleRun(ctx, item); err != nil {
				s.log.Warn("run scheduling deferred", "run_id", item.RunID, "err", err)
				if err := s.store.DeferRunSchedule(ctx, item.Realm, item.RunID, err.Error()); err != nil && ctx.Err() == nil {
					s.log.Warn("persist schedule delivery error", "err", err)
				}
			}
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
	if !domain.DelegationStateActive(run.State) || task.SchedulerTaskID != run.ID {
		return s.store.RecordRunPlacement(ctx, realm, run.ID, run.State, run.AssignedNodeID)
	}
	schedule, err := runSchedule(task, item.AvoidNodeID)
	if err != nil {
		return err
	}
	placement, err := s.placeRun(ctx, realm, run.ID, schedule, task)
	if err != nil {
		return err
	}
	return s.store.RecordRunPlacement(ctx, realm, run.ID, placement.State, placement.NodeID)
}
