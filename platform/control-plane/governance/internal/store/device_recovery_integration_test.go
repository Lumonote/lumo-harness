package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Each recovery gets a new scheduler task ID. It is the second business run
// but the first placement of this ID, even when the same worker retries.
func dispatchRecoveredDeviceRun(t *testing.T) (*Store, string, domain.TaskResult) {
	t.Helper()
	ctx := context.Background()
	s := deliveryTestStore(t)
	seedResultTask(t, s, "task", "")
	old := seedDeviceCommand(t, s, "task", "task-run-1", "device-a", "conn-a", "completed")
	failure := resultFor("task")
	failure.State = "FAILED"
	if err := s.RecordDeviceTaskResult(ctx, "realm", "device-a", "conn-a", old, failure); err != nil {
		t.Fatal(err)
	}
	task, err := s.GetDelegationTask(ctx, "realm", "task")
	if err != nil {
		t.Fatal(err)
	}
	run, err := s.RecoverTaskRun(ctx, RecoveryDecision{Actor: "manager", Reason: "switch device", Observed: task}, "task-run-2", task.AssigneeWorkerID, nil)
	if err != nil || run.Attempt != 2 || run.SchedulerTaskID != run.ID {
		t.Fatal("recovery", run, err)
	}
	seedRuntimeDevice(t, s)
	if _, err := s.pool.Exec(ctx, `ALTER TABLE scheduler_tasks ADD COLUMN deadline_ms BIGINT NOT NULL DEFAULT 0;
	 CREATE TABLE scheduler_dispatch_outbox(id BIGSERIAL PRIMARY KEY,task_id TEXT,attempt INT,node_id TEXT,delivered_at BIGINT,claimed_by TEXT,claimed_at BIGINT);
	 INSERT INTO scheduler_tasks(task_id,realm,worker_id,node_id,attempt,state) VALUES('task-run-2','realm','user:employee','desktop',1,'PLACED');
	 INSERT INTO scheduler_task_attempts(task_id,realm,node_id,attempt,state) VALUES('task-run-2','realm','desktop',1,'PLACED');
	 INSERT INTO scheduler_dispatch_outbox(task_id,attempt,node_id) VALUES('task-run-2',1,'desktop')`); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordRunPlacement(ctx, claimScheduledRun(t, s, run.ID), "ASSIGNED", "desktop"); err != nil {
		t.Fatal(err)
	}
	if n, err := s.DispatchDeviceTasks(ctx, 2); err != nil || n != 1 {
		t.Fatalf("business run 2, scheduler attempt 1: dispatched %d commands: %v", n, err)
	}
	commands, err := s.ClaimDeviceCommands(ctx, "realm", "desktop", "connection")
	if err != nil || len(commands) != 1 || commands[0].Action != "execute_task" {
		t.Fatal("claim", commands, err)
	}
	cmd := commands[0]
	var body struct {
		Attempt    int    `json:"attempt"`
		RunID      string `json:"run_id"`
		SessionRef string `json:"session_ref"`
	}
	if json.Unmarshal(cmd.Body, &body) != nil || body.Attempt != run.Attempt || body.RunID != run.ID || body.SessionRef == "" {
		t.Fatalf("incorrect device envelope: %s", cmd.Body)
	}
	if countRows(t, s, `SELECT count(*) FROM governance_device_commands WHERE id=$1 AND attempt=1 AND session_ref=$2`, cmd.ID, body.SessionRef) != 1 {
		t.Fatal("command lost the scheduler attempt")
	}
	return s, cmd.ID, domain.TaskResult{TaskID: task.ID, RunID: run.ID, SessionRef: body.SessionRef, NodeID: "desktop", Summary: "second run"}
}

func recoveredDeviceContract(cmd, session string) PrepareTrustedDeliveryRequest {
	return PrepareTrustedDeliveryRequest{Kind: "device", CommandID: cmd, SessionRef: session,
		ExecutionContext: &domain.DeliveryExecutionContext{Engine: "native", ContextDigest: strings.Repeat("f", 64), Capabilities: []string{"native:tools"}}}
}

func TestDeviceRecoveryUsesIndependentAttempts(t *testing.T) {
	for _, outcome := range []string{"complete", "cancel", "reject"} {
		t.Run(outcome, func(t *testing.T) {
			ctx := context.Background()
			s, cmd, result := dispatchRecoveredDeviceRun(t)
			ack, terminal, scheduler := "completed", "COMPLETED", "COMPLETED"
			events := []string{"device_execution_dispatched", "device_execution_accepted"}
			if outcome == "reject" {
				ack, terminal, scheduler = "failed", "FAILED", "FAILED"
				events[1] = "device_execution_rejected"
			}
			if err := s.CompleteDeviceCommand(ctx, "realm", "desktop", "connection", cmd, ack, nil); err != nil {
				t.Fatal("assignment acknowledgement", err)
			}
			switch outcome {
			case "cancel":
				terminal, scheduler = "CANCELLED", "ABORTED"
				events = append(events, "device_execution_cancel_requested")
				if _, err := s.pool.Exec(ctx, `UPDATE scheduler_tasks SET state='CANCELLING' WHERE task_id='task-run-2'`); err != nil {
					t.Fatal(err)
				}
				if n, err := s.DispatchDeviceCancellations(ctx, 1); err != nil || n != 1 {
					t.Fatal("cancel dispatch", n, err)
				}
				if countRows(t, s, `SELECT count(*) FROM governance_device_commands WHERE action='cancel_task' AND run_id=$1 AND attempt=1 AND body->>'attempt'='2' AND session_ref=$2`, result.RunID, result.SessionRef) != 1 {
					t.Fatal("cancel did not retain both attempts")
				}
			case "complete":
				req := recoveredDeviceContract(cmd, result.SessionRef)
				d, err := s.PrepareTrustedDelivery(ctx, "realm", result.TaskID, result.RunID, "employee", req, false)
				if err != nil || d.Contract.Attempt != 2 {
					t.Fatal("delivery contract", d.Contract.Attempt, err)
				}
				result.Output, err = json.Marshal(map[string]any{"reply": "delivered", "trusted_delivery": map[string]any{
					"contract_digest": d.ContractDigest, "context_digest": req.ExecutionContext.ContextDigest, "effects_state": "unobserved"}})
				if err != nil {
					t.Fatal(err)
				}
			}
			if outcome != "reject" {
				result.State = terminal
				if err := s.RecordDeviceTaskResult(ctx, "realm", "desktop", "connection", cmd, result); err != nil {
					t.Fatal("final receipt", err)
				}
			}
			if got := storedResult(t, s, result.RunID); got.State != terminal || got.NodeID != "desktop" || got.SessionRef != result.SessionRef {
				t.Fatal("wrong result", got)
			}
			if countRows(t, s, `SELECT count(*) FROM governance_task_runs r
			 JOIN governance_delegation_tasks t ON t.id=r.task_id AND t.scheduler_task_id=r.id
			 JOIN scheduler_tasks s ON s.task_id=r.id JOIN scheduler_task_attempts a ON a.task_id=s.task_id AND a.attempt=s.attempt
			 WHERE r.id=$1 AND r.attempt=2 AND t.state=$2 AND r.state=$2 AND s.attempt=1 AND s.state=$3 AND a.state=$3`, result.RunID, terminal, scheduler) != 1 {
				t.Fatal("recovered run and placement did not finish together")
			}
			if first := storedResult(t, s, "task-run-1"); first.State != "FAILED" || first.NodeID != "device-a" {
				t.Fatal("old receipt changed", first)
			}
			for _, event := range events {
				if countRows(t, s, `SELECT count(*) FROM governance_task_audit WHERE task_id=$1 AND event=$2
				 AND detail->>'run_id'=$3 AND detail->>'attempt'='2' AND detail->>'scheduler_attempt'='1'`, result.TaskID, event, result.RunID) != 1 {
					t.Fatal("attempts missing from audit", event)
				}
			}
		})
	}
}

func TestDeviceRecoveryFencesReplacedPlacement(t *testing.T) {
	for _, stage := range []string{"ack", "result"} {
		t.Run(stage, func(t *testing.T) {
			ctx := context.Background()
			s, cmd, result := dispatchRecoveredDeviceRun(t)
			ack := func(state string) error {
				return s.CompleteDeviceCommand(ctx, "realm", "desktop", "connection", cmd, state, nil)
			}
			want := "ASSIGNED"
			if stage == "result" {
				if err := ack("completed"); err != nil {
					t.Fatal(err)
				}
				want = "RUNNING"
			}
			// The new placement has the same node and its number now happens
			// to equal the business attempt. The old command still belongs to 1.
			if _, err := s.pool.Exec(ctx, `UPDATE scheduler_tasks SET attempt=2 WHERE task_id='task-run-2';
			 INSERT INTO scheduler_task_attempts(task_id,realm,node_id,attempt,state)
			 SELECT task_id,realm,node_id,attempt,state FROM scheduler_tasks WHERE task_id='task-run-2'`); err != nil {
				t.Fatal(err)
			}
			if stage == "ack" {
				for _, ackState := range []string{"completed", "failed"} {
					if err := ack(ackState); !errors.Is(err, ErrConflict) {
						t.Fatalf("stale assignment %s: %v", ackState, err)
					}
				}
			} else {
				req := recoveredDeviceContract(cmd, result.SessionRef)
				if _, err := s.PrepareTrustedDelivery(ctx, "realm", result.TaskID, result.RunID, "employee", req, false); !errors.Is(err, ErrForbidden) {
					t.Fatal("stale device contract", err)
				}
				result.State = "COMPLETED"
				if err := s.RecordDeviceTaskResult(ctx, "realm", "desktop", "connection", cmd, result); !errors.Is(err, ErrConflict) {
					t.Fatal("stale result", err)
				}
			}
			if countRows(t, s, `SELECT count(*) FROM governance_task_results WHERE run_id=$1`, result.RunID) != 0 ||
				countRows(t, s, `SELECT count(*) FROM governance_task_runs r JOIN governance_delegation_tasks t ON t.id=r.task_id
				 WHERE r.id=$1 AND r.state=$2 AND t.state=$2`, result.RunID, want) != 1 {
				t.Fatal("stale receipt changed the current run")
			}
		})
	}
}
