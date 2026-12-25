package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

var ErrRecoveryEffects = fmt.Errorf("%w: unresolved external effects prohibit a new execution attempt", ErrConflict)

// PlanRecovery is the version the operator actually inspected, never a grant.
type PlanRecovery struct {
	Realm     string `json:"realm"`
	User      string `json:"user"`
	Project   string `json:"project"`
	Plan      string `json:"plan"`
	Revision  int    `json:"revision"`
	Run       string `json:"run"`
	Attempt   int    `json:"attempt"`
	Worker    string `json:"worker"`
	State     string `json:"state"`
	Node      string `json:"node"`
	AvoidNode bool   `json:"avoid_node"`
}

type RecoveryDecision struct {
	Actor, Reason string
	Admin         bool
	Expected      *PlanRecovery
	SchedulerID   *string
	Observed      domain.DelegatedTask
}

func (e PlanRecovery) validate(task domain.DelegatedTask, current domain.TaskRun, actor string) error {
	if e.Plan == "" || e.Revision < 1 || e.Run == "" || e.Attempt < 1 || e.User == "" || e.Realm == "" || e.Project == "" ||
		e.Worker == "" || e.State == "" || e.AvoidNode && strings.TrimSpace(e.Node) == "" {
		return ErrBadRequest
	}
	if e.User != actor || e.Realm != task.Realm || e.Project != task.ProjectID || e.Worker != task.AssigneeWorkerID ||
		e.Node != task.AssignedNodeID || e.State != task.State || e.Run != task.SchedulerTaskID ||
		current.Realm != task.Realm || current.TaskID != task.ID || current.ID != e.Run || current.SchedulerTaskID != e.Run ||
		current.Attempt != e.Attempt || current.WorkerID != e.Worker || current.AssignedNodeID != e.Node || current.State != e.State {
		return ErrConflict
	}
	return nil
}

func (d RecoveryDecision) check(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, current, next domain.TaskRun, assignment *TaskRunAssignment) error {
	if !task.Recoverable() {
		return ErrConflict
	}
	if task.State != d.Observed.State || task.ProjectID != d.Observed.ProjectID || task.AssigneeUserID != d.Observed.AssigneeUserID ||
		task.AssigneeWorkerID != d.Observed.AssigneeWorkerID || task.SchedulerTaskID != d.Observed.SchedulerTaskID ||
		d.SchedulerID != nil && *d.SchedulerID != task.SchedulerTaskID {
		return ErrConflict
	}
	worker := task.AssigneeWorkerID
	if worker == "" && task.AssigneeUserID != "" {
		worker = "user:" + task.AssigneeUserID
	}
	if (assignment == nil) != (next.WorkerID == worker) {
		return ErrConflict
	}
	if d.Expected != nil {
		if err := d.Expected.validate(task, current, d.Actor); err != nil {
			return err
		}
	}
	// Recheck participation before changing the assignee, not afterwards.
	return authorizeArtifactWrite(ctx, tx, task.Realm, task.ID, d.Actor, d.Admin)
}

func (s *Store) RecoverTaskRun(ctx context.Context, decision RecoveryDecision, runID, worker string, assignment *TaskRunAssignment) (domain.TaskRun, error) {
	decision.Reason = strings.TrimSpace(decision.Reason)
	if decision.Actor == "" || (assignment != nil || decision.Expected != nil) && decision.Reason == "" || utf8.RuneCountInString(decision.Reason) > 500 ||
		assignment != nil && assignment.WorkerID != worker {
		return domain.TaskRun{}, ErrBadRequest
	}
	run := domain.TaskRun{ID: runID, SchedulerTaskID: runID, WorkerID: worker, State: domain.DelegationQueued}
	return s.createNextTaskRun(ctx, decision.Observed.Realm, decision.Observed.ID, run, assignment, &decision)
}

func latestRunForUpdate(ctx context.Context, tx pgx.Tx, realm, taskID string) (domain.TaskRun, error) {
	var current domain.TaskRun
	err := scanTaskRun(tx.QueryRow(ctx, taskRunSelect+` WHERE realm=$1 AND task_id=$2 ORDER BY attempt DESC LIMIT 1 FOR UPDATE`, realm, taskID), &current)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.TaskRun{}, nil
	}
	return current, err
}

func (d RecoveryDecision) record(ctx context.Context, tx pgx.Tx, previous, next domain.TaskRun, reassigned bool) error {
	event := "retry_requested"
	if reassigned {
		event = "reassigned"
	}
	detail := map[string]any{
		"from_run_id": previous.ID, "from_attempt": previous.Attempt, "from_state": d.Observed.State,
		"from_worker_id": previous.WorkerID, "to_worker_id": next.WorkerID, "run_id": next.ID,
		"scheduler_task_id": next.SchedulerTaskID, "attempt": next.Attempt, "reason": d.Reason,
	}
	if e := d.Expected; e != nil {
		detail["plan_id"], detail["plan_revision"] = e.Plan, e.Revision
		if e.AvoidNode {
			// Persist the exclusion with this delivery, not on the task template.
			tag, err := tx.Exec(ctx, `UPDATE governance_task_scheduling SET avoid_node_id=$3 WHERE realm=$1 AND run_id=$2 AND delivered_at IS NULL`, next.Realm, next.ID, previous.AssignedNodeID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() != 1 {
				return ErrConflict
			}
			detail["avoid_node_id"] = previous.AssignedNodeID
		}
	}
	raw, err := json.Marshal(detail)
	if err != nil {
		return err
	}
	return insertTaskAudit(ctx, tx, next.TaskID, event, d.Actor, raw)
}
