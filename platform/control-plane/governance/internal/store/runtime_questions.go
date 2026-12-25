package store

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

//go:embed runtime_questions.sql
var runtimeQuestionsDDL string

type runtimeQuestionState struct {
	id, status, answerer, answer, claim, digest string
	revision                                    int64
}

func runtimeAnswerDigest(answer string) string {
	sum := sha256.Sum256([]byte(answer))
	return hex.EncodeToString(sum[:])
}

// Every write, including a lost-response retry, checks the current identity
// before reading any receipts. Polling never acquires the organization write
// lock, changes the queue, or returns the answer to the caller.
func (s *Store) RuntimeQuestion(ctx context.Context, realm string, cmd domain.RuntimeQuestionCommand) (domain.RuntimeQuestionReceipt, error) {
	var out domain.RuntimeQuestionReceipt
	if realm == "" || !cmd.Valid() {
		return out, ErrBadRequest
	}
	var tx pgx.Tx
	var err error
	if cmd.Action == "poll" {
		tx, err = s.pool.Begin(ctx)
	} else {
		tx, err = s.beginOrganizationChange(ctx, realm)
	}
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	task, run, err := questionRun(ctx, tx, realm, cmd.TaskID, cmd.Action != "poll")
	if err != nil {
		return out, err
	}
	if run.ID != cmd.RunID || run.Attempt != cmd.Attempt || run.WorkerID != cmd.WorkerID ||
		run.SessionRef != cmd.SessionRef || run.AssignedNodeID != cmd.NodeID {
		return out, ErrConflict
	}
	snapshot, err := runtimeQuestionAuthority(ctx, tx, task, run, cmd.InstanceID, cmd.QuestionToken)
	if err != nil {
		return out, err
	}

	var current runtimeQuestionState
	if cmd.Action != "ask" {
		err = tx.QueryRow(ctx, `SELECT id,status,revision,answerer,claim_id,answer_sha256,
     CASE WHEN $10='claim' THEN answer ELSE '' END
   FROM governance_task_questions WHERE realm=$1 AND task_id=$2 AND run_id=$3 AND attempt=$4
    AND worker_id=$5 AND node_id=$6 AND session_ref=$7 AND instance_id=$8 AND id=$9 AND executor_kind='runtime'`,
			realm, task.ID, run.ID, run.Attempt, run.WorkerID, run.AssignedNodeID, run.SessionRef, cmd.InstanceID, cmd.ID, cmd.Action).
			Scan(&current.id, &current.status, &current.revision, &current.answerer, &current.claim, &current.digest, &current.answer)
		if errors.Is(err, pgx.ErrNoRows) {
			return out, ErrConflict
		}
		if err != nil {
			return out, err
		}
		if current.answerer != task.RequesterUserID {
			if err = questionParticipant(ctx, tx, task, current.answerer); err != nil {
				return out, err
			}
		}
		if cmd.Action == "poll" {
			out.QuestionReceipt = domain.QuestionReceipt{ID: current.id, Revision: current.revision, Status: current.status, OperationID: cmd.OperationID}
			return out, tx.Commit(ctx)
		}
	}
	digest := deliveryDigest(cmd)
	var saved string
	err = tx.QueryRow(ctx, `SELECT question_id,revision,status,operation_id,request_hash FROM governance_runtime_question_operations
  WHERE realm=$1 AND run_id=$2 AND operation_id=$3`, realm, cmd.RunID, cmd.OperationID).
		Scan(&out.ID, &out.Revision, &out.Status, &out.OperationID, &saved)
	if err == nil {
		if digest != saved {
			return domain.RuntimeQuestionReceipt{}, ErrConflict
		}
		if cmd.Action == "claim" {
			// A claim is a single-consumer capability. Never reopen the input after
			// it has been consumed, revoked, or superseded.
			if current.status != "claimed" || current.claim != cmd.OperationID || current.revision != out.Revision {
				return domain.RuntimeQuestionReceipt{}, ErrConflict
			}
			out.Answer = current.answer
		}
		return out, tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	out.OperationID = cmd.OperationID
	if cmd.Action == "ask" {
		err = createRuntimeQuestion(ctx, tx, task, snapshot, cmd, &out)
	} else {
		err = current.advance(ctx, tx, realm, cmd, &out)
	}
	if err != nil {
		return domain.RuntimeQuestionReceipt{}, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO governance_runtime_question_operations
 (realm,run_id,operation_id,request_hash,question_id,action,revision,status)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, realm, run.ID, cmd.OperationID, digest, out.ID, cmd.Action, out.Revision, out.Status)
	if err != nil {
		return domain.RuntimeQuestionReceipt{}, err
	}
	detail, _ := json.Marshal(map[string]any{"question_id": out.ID, "run_id": run.ID, "attempt": run.Attempt,
		"node_id": run.AssignedNodeID, "revision": out.Revision, "status": out.Status, "action": cmd.Action, "executor_kind": "runtime"})
	if err = insertTaskAudit(ctx, tx, task.ID, "runtime_question_updated", run.WorkerID, detail); err != nil {
		return domain.RuntimeQuestionReceipt{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return domain.RuntimeQuestionReceipt{}, err
	}
	return out, nil
}

func (q runtimeQuestionState) advance(ctx context.Context, tx pgx.Tx, realm string, cmd domain.RuntimeQuestionCommand, out *domain.RuntimeQuestionReceipt) error {
	if q.revision != cmd.ExpectedRevision {
		return ErrConflict
	}
	switch cmd.Action {
	case "claim":
		if q.status != "answered" || q.answer == "" {
			return ErrConflict
		}
		q.status, q.claim, q.digest = "claimed", cmd.OperationID, runtimeAnswerDigest(q.answer)
		out.Answer = q.answer
	case "consume":
		if q.status != "claimed" || q.claim != cmd.ClaimID || q.digest != cmd.AnswerSHA256 {
			return ErrConflict
		}
		q.status = "consumed"
	case "resume":
		if q.status != "consumed" || q.claim != cmd.ClaimID {
			return ErrConflict
		}
		q.status = "resumed"
	case "cancel":
		if q.status != "open" && q.status != "answered" && q.status != "claimed" {
			return ErrConflict
		}
		q.status = "cancelled"
	default:
		return ErrBadRequest
	}
	err := tx.QueryRow(ctx, `UPDATE governance_task_questions SET status=$4,claim_id=$5,answer_sha256=$6,
  answer=CASE WHEN $4='cancelled' THEN '' ELSE answer END,
  answered_at=CASE WHEN $4='cancelled' THEN NULL ELSE answered_at END,
  offered_to='',revision=revision+1,updated_at=clock_timestamp()
  WHERE realm=$1 AND id=$2 AND revision=$3 AND executor_kind='runtime' RETURNING id,revision,status`,
		realm, q.id, q.revision, q.status, q.claim, q.digest).Scan(&out.ID, &out.Revision, &out.Status)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrConflict
	}
	return err
}
