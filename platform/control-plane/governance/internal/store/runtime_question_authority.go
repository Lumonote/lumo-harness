package store

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func runtimeQuestionRun(task domain.DelegatedTask, run domain.TaskRun) bool {
	return activeQuestionRun(task, run) && task.ProjectID != "" && task.State == domain.DelegationRunning &&
		run.State == domain.DelegationRunning && task.BusinessState == domain.BusinessExecuting &&
		strings.HasPrefix(run.WorkerID, "agent:") && run.AssignedNodeID != "" && run.SessionRef != "" &&
		task.AssignedNodeID == run.AssignedNodeID && task.SchedulerTaskID == run.ID && run.SchedulerTaskID == run.ID &&
		(task.IntentContract == nil || (task.IntentContract.ParentTaskID == "" && task.IntentContract.Depth == 0))
}

// The service token authenticates the caller class. The per-admission token,
// instance, live scheduler placement and frozen preset authenticate this turn.
// Human replies may check availability without receiving the admission token.
func runtimeQuestionAuthority(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, run domain.TaskRun, instance, token string) (domain.RunExecutionSnapshot, error) {
	var snapshot domain.RunExecutionSnapshot
	if !runtimeQuestionRun(task, run) || instance == "" {
		return snapshot, ErrConflict
	}
	var owner string
	err := tx.QueryRow(ctx, `SELECT p.id,p.revision,p.provider,p.model_ref,p.owner_user_id
 FROM lumo_governed_executions e
 JOIN scheduler_tasks s ON s.realm=e.realm AND s.task_id=e.run_id AND s.node_id=e.node_id
     AND s.worker_id=e.worker_id AND s.project_id=e.project_id AND s.attempt=e.attempt
 JOIN governance_worker_heartbeats h ON h.realm=e.realm AND h.node_id=e.node_id AND h.worker_id=e.worker_id AND h.instance_id=e.instance_id
 JOIN governance_agent_presets p ON p.realm=e.realm AND 'agent:'||p.id=e.worker_id AND p.revision=h.preset_revision
 WHERE e.realm=$1 AND e.run_id=$2 AND e.worker_id=$3 AND e.node_id=$4 AND e.project_id=$5 AND e.instance_id=$6
   AND e.result IS NULL AND e.execution->>'runId'=e.run_id AND e.execution->>'instanceId'=e.instance_id
   AND e.execution->>'sessionRef'=$7 AND e.execution->>'attempt'=$8 AND e.execution->>'questionMode'=$9
   AND e.execution->>'questionToken'<>'' AND ($10='' OR e.execution->>'questionToken'=$10)
   AND e.execution->'task'->>'id'=$11 AND e.execution->'task'->>'intent'=$12
   AND e.execution->'task'->>'project_id'=e.project_id AND e.execution->'task'->>'realm'=e.realm
   AND e.execution->'preset'->>'owner_user_id'=p.owner_user_id AND e.execution->'preset'->>'revision'=p.revision::text
   AND e.execution->'preset'->>'id'=p.id AND e.execution->'preset'->>'provider'=p.provider
   AND e.execution->'preset'->>'model_ref'=p.model_ref AND e.execution->'preset'->>'output_profile'=p.output_profile
   AND p.status='active' AND (p.project_id='' OR p.project_id=e.project_id) AND p.output_profile='platform-closed-text-v1'
   AND p.connector_ids='[]'::jsonb AND p.knowledge_space_ids='[]'::jsonb AND p.system_prompt_ref=''
   AND h.status IN ('active','draining') AND h.updated_at>=clock_timestamp()-interval '30 seconds'
   AND e.accepted_at+p.timeout_seconds*interval '1 second'>clock_timestamp()
   AND s.state='RUNNING' AND (s.deadline_ms=0 OR s.deadline_ms>extract(epoch FROM clock_timestamp())*1000)
   AND NOT EXISTS(SELECT 1 FROM scheduler_control_commands c WHERE c.task_id=s.task_id AND c.attempt=s.attempt
     AND c.node_id=s.node_id AND c.command IN ('CANCEL','PREEMPT'))
   AND NOT EXISTS(SELECT 1 FROM governance_run_reviews WHERE realm=e.realm AND review_run_id=e.run_id)
   AND NOT EXISTS(SELECT 1 FROM governance_trusted_deliveries WHERE realm=e.realm AND run_id=e.run_id)
   AND NOT EXISTS(SELECT 1 FROM governance_task_results WHERE realm=e.realm AND run_id=e.run_id)
 FOR SHARE OF e,s,h,p`, task.Realm, run.ID, run.WorkerID, run.AssignedNodeID, task.ProjectID, instance, run.SessionRef,
		strconv.Itoa(run.Attempt), domain.ClarifiedTextProfile, token, task.ID, task.Intent).Scan(&snapshot.PresetID, &snapshot.PresetRevision, &snapshot.Provider, &snapshot.Model, &owner)
	if errors.Is(err, pgx.ErrNoRows) {
		return snapshot, ErrForbidden
	}
	if err != nil {
		return snapshot, err
	}
	if _, err = planRole(ctx, tx, task.Realm, task.ProjectID, owner, false); err != nil {
		return snapshot, err
	}
	if err = requireCurrentProgressRole(ctx, tx, task.Realm, owner); err != nil {
		return snapshot, err
	}
	if err = questionParticipant(ctx, tx, task, task.RequesterUserID); err != nil {
		return snapshot, err
	}
	snapshot.Realm, snapshot.TaskID, snapshot.RunID = task.Realm, task.ID, run.ID
	snapshot.WorkerID, snapshot.NodeID, snapshot.SessionRef = run.WorkerID, run.AssignedNodeID, run.SessionRef
	snapshot.OutputProfile, snapshot.Intent, snapshot.IntentContract = domain.ClarifiedTextProfile, task.Intent, task.IntentContract
	return snapshot, nil
}

// Freeze the non-closed profile under the same task and run locks used by
// PrepareRunExecution. Neither profile can overwrite the other after admission.
func createRuntimeQuestion(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, snapshot domain.RunExecutionSnapshot, cmd domain.RuntimeQuestionCommand, out *domain.RuntimeQuestionReceipt) error {
	line, body, ok := strings.Cut(task.Intent, "\n")
	if !ok || !strings.HasPrefix(line, "/clarify ") || strings.TrimSpace(strings.TrimPrefix(line, "/clarify ")) != cmd.Text || strings.TrimSpace(body) == "" {
		return ErrForbidden
	}
	raw, err := json.Marshal(snapshot)
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO governance_run_execution_snapshots(run_id,realm,task_id,snapshot)
 SELECT $1::text,$2::text,$3::text,$4::jsonb
 WHERE NOT EXISTS(SELECT FROM governance_task_artifacts WHERE realm=$2 AND run_id=$1)
 ON CONFLICT(run_id) DO NOTHING`, cmd.RunID, task.Realm, task.ID, raw)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return tx.QueryRow(ctx, `INSERT INTO governance_task_questions
  (realm,task_id,run_id,attempt,worker_id,node_id,asked_by,answerer,prompt,executor_kind,session_ref,instance_id)
  VALUES($1,$2,$3,$4,$5,$6,$5,$7,$8,'runtime',$9,$10) RETURNING id,revision,status`,
		task.Realm, task.ID, cmd.RunID, cmd.Attempt, cmd.WorkerID, cmd.NodeID, task.RequesterUserID, cmd.Text, cmd.SessionRef, cmd.InstanceID).Scan(&out.ID, &out.Revision, &out.Status)
}

// Validate the wire text shape without publishing a closed-output manifest.
func validateClarifiedResult(ctx context.Context, tx pgx.Tx, realm string, result domain.TaskResult) error {
	if len(result.Files) > 0 || len(result.RepositoryFiles) > 0 || len(result.ReviewFileReceipts) > 0 {
		return ErrConflict
	}
	if _, _, err := domain.BuildRunOutputManifest(result); err != nil {
		return ErrConflict
	}
	var resumed bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_task_questions
  WHERE realm=$1 AND task_id=$2 AND run_id=$3 AND executor_kind='runtime' AND status='resumed'
   AND node_id=$4 AND session_ref=$5 AND claim_id<>'' AND answer_sha256<>'')`,
		realm, result.TaskID, result.RunID, result.NodeID, result.SessionRef).Scan(&resumed)
	if err != nil {
		return err
	}
	if !resumed {
		return ErrConflict
	}
	return nil
}
