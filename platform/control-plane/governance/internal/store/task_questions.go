package store

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

//go:embed task_questions.sql
var taskQuestionsDDL string

func activeQuestionRun(task domain.DelegatedTask, run domain.TaskRun) bool {
	return run.ID != "" && task.ID == run.TaskID && task.AssigneeWorkerID == run.WorkerID &&
		task.BusinessState != domain.BusinessRejected && domain.TaskProgressWritable(task, run)
}

// Bind every question to the designated worker. A contributor with reporting
// access is not necessarily the person who actually executes this task.
func humanQuestionExecutor(task domain.DelegatedTask, run domain.TaskRun, actor string) bool {
	return actor != "" && task.AssigneeUserID == actor && run.WorkerID == "user:"+actor
}

func questionRecipientMatches(task domain.DelegatedTask, run domain.TaskRun, q domain.TaskQuestion) bool {
	if q.ExecutorKind == "runtime" {
		return q.WorkerID == run.WorkerID && q.NodeID == run.AssignedNodeID &&
			q.AskedBy == run.WorkerID && runtimeQuestionRun(task, run)
	}
	return q.WorkerID == run.WorkerID && q.NodeID == run.AssignedNodeID && humanQuestionExecutor(task, run, q.AskedBy)
}

func questionRun(ctx context.Context, tx pgx.Tx, realm, taskID string, write bool) (domain.DelegatedTask, domain.TaskRun, error) {
	var task domain.DelegatedTask
	var run domain.TaskRun
	tQuery := delegationSelect + ` WHERE t.realm=$1 AND t.id=$2`
	rQuery := taskRunSelect + ` WHERE realm=$1 AND task_id=$2 ORDER BY attempt DESC LIMIT 1`
	if write {
		tQuery += " FOR UPDATE OF t"
		rQuery += " FOR UPDATE"
	}
	err := scanDelegatedTask(tx.QueryRow(ctx, tQuery, realm, taskID), &task)
	if errors.Is(err, pgx.ErrNoRows) {
		return task, run, ErrNotFound
	}
	if err != nil {
		return task, run, err
	}
	err = scanTaskRun(tx.QueryRow(ctx, rQuery, realm, taskID), &run)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return task, run, err
}

func questionParticipant(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, user string) error {
	if task.ProjectID != "" {
		// Project membership can be revoked independently of the task grants.
		if _, err := planRole(ctx, tx, task.Realm, task.ProjectID, user, false); err != nil {
			return err
		}
	}
	return authorizeCollaborationTx(ctx, tx, task.Realm, task.ID, user, false, true)
}

// This mutation never modifies task assignments, approvals, checkpoints or
// business state. The durable answer is the delivery queue for its one worker.
func (s *Store) ActOnQuestion(ctx context.Context, realm, taskID, actor string, cmd domain.QuestionCommand) (domain.QuestionReceipt, error) {
	var out domain.QuestionReceipt
	if actor != cmd.User || realm != cmd.Realm || actor == "" || realm == "" {
		return out, ErrForbidden
	}
	if !cmd.Valid() {
		return out, ErrBadRequest
	}
	tx, err := s.beginOrganizationChange(ctx, realm)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	task, run, err := questionRun(ctx, tx, realm, taskID, true)
	if err != nil {
		return out, err
	}
	if err = questionParticipant(ctx, tx, task, actor); err != nil {
		return out, err
	}
	if cmd.IsExecutionAction() {
		if err = requireCurrentProgressRole(ctx, tx, realm, actor); err != nil {
			return out, err
		}
	}
	// Revalidation precedes a replay. A receipt contains no previous message.
	raw, err := json.Marshal(struct {
		Task    string
		Command domain.QuestionCommand
	}{taskID, cmd})
	if err != nil {
		return out, err
	}
	hash := sha256.Sum256(raw)
	digest := hex.EncodeToString(hash[:])
	var saved string
	err = tx.QueryRow(ctx, `SELECT question_id,revision,status,operation_id,request_hash FROM governance_task_question_operations
        WHERE realm=$1 AND actor=$2 AND operation_id=$3`, realm, actor, cmd.OperationID).Scan(&out.ID, &out.Revision, &out.Status, &out.OperationID, &saved)
	if err == nil {
		if saved != digest {
			return domain.QuestionReceipt{}, ErrConflict
		}
		return out, tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	if !activeQuestionRun(task, run) || cmd.RunID != run.ID || cmd.Attempt != run.Attempt {
		return out, ErrConflict
	}
	if cmd.IsExecutionAction() && !humanQuestionExecutor(task, run, actor) {
		return out, ErrForbidden
	}
	out.OperationID = cmd.OperationID
	if cmd.Action == "ask" {
		target := cmd.TargetUserID
		if target == "" {
			target = task.RequesterUserID
		}
		if target == actor {
			return out, ErrBadRequest
		}
		if err = questionParticipant(ctx, tx, task, target); err != nil {
			return out, err
		}
		err = tx.QueryRow(ctx, `INSERT INTO governance_task_questions
            (realm,task_id,run_id,attempt,worker_id,node_id,asked_by,answerer,prompt)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,revision,status`,
			realm, task.ID, run.ID, run.Attempt, run.WorkerID, run.AssignedNodeID, actor, target, cmd.Text).Scan(&out.ID, &out.Revision, &out.Status)
	} else {
		err = updateQuestion(ctx, tx, task, run, actor, cmd, &out)
	}
	if err != nil {
		return domain.QuestionReceipt{}, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO governance_task_question_operations
        (realm,actor,operation_id,request_hash,question_id,action,revision,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, realm, actor, out.OperationID, digest, out.ID, cmd.Action, out.Revision, out.Status)
	if err != nil {
		return domain.QuestionReceipt{}, err
	}
	detail, _ := json.Marshal(map[string]any{"question_id": out.ID, "run_id": run.ID, "attempt": run.Attempt, "revision": out.Revision, "action": cmd.Action, "status": out.Status})
	if err = insertTaskAudit(ctx, tx, task.ID, "question_updated", actor, detail); err != nil {
		return domain.QuestionReceipt{}, err
	}
	return out, tx.Commit(ctx)
}

func updateQuestion(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, run domain.TaskRun, actor string, cmd domain.QuestionCommand, out *domain.QuestionReceipt) error {
	var q domain.TaskQuestion
	var instance string
	err := tx.QueryRow(ctx, `SELECT asked_by,answerer,offered_to,status,revision,worker_id,node_id,executor_kind,session_ref,instance_id FROM governance_task_questions
        WHERE realm=$1 AND task_id=$2 AND id=$3 AND run_id=$4 AND attempt=$5 FOR UPDATE`, task.Realm, task.ID, cmd.ID, run.ID, run.Attempt).
		Scan(&q.AskedBy, &q.Answerer, &q.OfferedTo, &q.Status, &q.Revision, &q.WorkerID, &q.NodeID, &q.ExecutorKind, &q.RuntimeSession, &instance)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrConflict
	}
	if err != nil {
		return err
	}
	if q.Revision != cmd.ExpectedRevision || !questionRecipientMatches(task, run, q) {
		return ErrConflict
	}
	if !slices.Contains(q.AvailableActions(actor, cmd.IsExecutionAction()), cmd.Action) {
		return ErrForbidden
	}
	if q.ExecutorKind == "runtime" && cmd.Action != "revoke" {
		if q.RuntimeSession != run.SessionRef {
			return ErrConflict
		}
		if _, err = runtimeQuestionAuthority(ctx, tx, task, run, instance, ""); err != nil {
			return err
		}
	}
	switch cmd.Action {
	case "answer":
		q.Status, q.OfferedTo = "answered", ""
	case "cancel", "revoke":
		q.Status, q.OfferedTo = "cancelled", ""
	case "offer":
		if cmd.TargetUserID == q.AskedBy || cmd.TargetUserID == actor {
			return ErrBadRequest
		}
		if err = questionParticipant(ctx, tx, task, cmd.TargetUserID); err != nil {
			return err
		}
		q.OfferedTo = cmd.TargetUserID
	case "accept":
		// A pending offer alone cannot preserve a revoked owner's authority.
		if err = questionParticipant(ctx, tx, task, q.Answerer); err != nil {
			return err
		}
		q.Answerer, q.OfferedTo = actor, ""
	case "decline", "withdraw":
		q.OfferedTo = ""
	case "claim":
		q.Status = "claimed"
	case "consume":
		q.Status = "consumed"
	case "resume":
		q.Status = "resumed"
	}
	return tx.QueryRow(ctx, `UPDATE governance_task_questions SET answerer=$4,offered_to=$5,status=$6,
        answer=CASE WHEN $6='answered' THEN $7 WHEN $6='cancelled' THEN '' ELSE answer END,
        answered_at=CASE WHEN $6='answered' THEN clock_timestamp() WHEN $6='cancelled' THEN NULL ELSE answered_at END,
        revision=revision+1,updated_at=clock_timestamp()
        WHERE realm=$1 AND task_id=$2 AND id=$3 RETURNING id,revision,status`,
		task.Realm, task.ID, cmd.ID, q.Answerer, q.OfferedTo, q.Status, cmd.Text).Scan(&out.ID, &out.Revision, &out.Status)
}
