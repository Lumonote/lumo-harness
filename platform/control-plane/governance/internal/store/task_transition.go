package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func (s *Store) TransitionBusinessTask(ctx context.Context, realm, taskID, event, actor string, gate domain.IntegrationGateFacts) (domain.DelegatedTask, error) {
	return s.TransitionWithCandidate(ctx, realm, taskID, event, actor, gate, nil)
}

func (s *Store) TransitionWithCandidate(ctx context.Context, realm, taskID, event, actor string, gate domain.IntegrationGateFacts, reader CandidateReader) (domain.DelegatedTask, error) {
	var proof *CandidateProof
	if event == "complete" && gate.ContractTestsPass && gate.SmokePass && reader != nil {
		t, err := s.Candidate(ctx, realm, taskID)
		if err != nil {
			return domain.DelegatedTask{}, err
		}
		if t != nil {
			result, err := s.readCandidateGroup(ctx, *t, actor, reader)
			if err != nil {
				return domain.DelegatedTask{}, err
			}
			if err = s.RecordCandidateObservation(ctx, actor, *t, &result.Result); err != nil {
				return domain.DelegatedTask{}, err
			}
			proof = result
		}
	}
	tx, err := s.beginOrganizationChange(ctx, realm)
	if err != nil {
		return domain.DelegatedTask{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var task domain.DelegatedTask
	if err := scanDelegatedTask(tx.QueryRow(ctx, delegationSelect+` WHERE t.realm=$1 AND t.id=$2 FOR UPDATE OF t`, realm, taskID), &task); errors.Is(err, pgx.ErrNoRows) {
		return domain.DelegatedTask{}, ErrNotFound
	} else if err != nil {
		return domain.DelegatedTask{}, err
	}
	current := task.BusinessState
	if current == "" {
		return domain.DelegatedTask{}, ErrLegacyTask
	}
	next, verdict, err := domain.TransitionBusinessTaskGated(current, event, gate)
	if err != nil {
		return domain.DelegatedTask{}, fmt.Errorf("%w: %v", ErrBadRequest, err)
	}
	if current == next {
		if err = authorizeTaskTransitionTx(ctx, tx, realm, taskID, actor, event); err != nil {
			return domain.DelegatedTask{}, err
		}
		return task, tx.Commit(ctx)
	}
	if event == "reject" || event == "archive" {
		summary, err := collaborationSummary(ctx, tx, realm, taskID)
		if err != nil {
			return domain.DelegatedTask{}, err
		}
		if domain.DelegationStateActive(task.State) || summary.Active > 0 {
			return domain.DelegatedTask{}, fmt.Errorf("%w: stop active executions before closing a task", ErrConflict)
		}
	}
	// Child acceptance and independent execution review are separate facts.
	var summary domain.CollaborationSummary
	var enforcedReview map[string]any
	if event == "complete" {
		// 结构前置条件先于闸门：子任务未验收、当前 Run 没有完成结果，这些都是 ErrConflict
		// （不改状态），与「本批组合验证没过」（改状态、回 ROUTING）是两件事，不能互相掩护。
		summary, err = collaborationSummary(ctx, tx, realm, taskID)
		if err != nil {
			return domain.DelegatedTask{}, err
		}
		if summary.Unresolved > 0 {
			return domain.DelegatedTask{}, fmt.Errorf("%w: %d child tasks still require acceptance", ErrConflict, summary.Unresolved)
		}
		if err = requireCurrentChildDeliveriesTx(ctx, tx, realm, taskID); err != nil {
			return domain.DelegatedTask{}, err
		}
		var completed bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_task_runs r
		  JOIN governance_task_results e ON e.run_id=r.id AND e.realm=r.realm
		  WHERE r.realm=$1 AND r.task_id=$2 AND r.state='COMPLETED' AND e.payload->>'state'='COMPLETED'
		    AND r.attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=$1 AND task_id=$2))`, realm, taskID).Scan(&completed); err != nil {
			return domain.DelegatedTask{}, err
		}
		if !completed {
			return domain.DelegatedTask{}, fmt.Errorf("%w: the current run has no completed execution result", ErrConflict)
		}
		// A completed receipt and another sign-off actor do not prove execution
		// impact. All workers must present the same immutable review evidence.
		enforcedReview, err = requireRunReviewTx(ctx, tx, realm, taskID)
		if err != nil {
			return domain.DelegatedTask{}, err
		}
	}
	if event == "reroute" {
		if domain.DelegationStateActive(task.State) {
			return domain.DelegatedTask{}, fmt.Errorf("%w: stop the active run before rerouting", ErrConflict)
		}
		if err := parentAcceptsWork(ctx, tx, task); err != nil {
			return domain.DelegatedTask{}, err
		}
	}
	if err = authorizeTaskTransitionTx(ctx, tx, realm, taskID, actor, event); err != nil {
		return domain.DelegatedTask{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE governance_delegation_tasks SET business_state=$3,updated_at=now() WHERE realm=$1 AND id=$2`, realm, taskID, next); err != nil {
		return domain.DelegatedTask{}, err
	}
	fields := map[string]any{"from": current, "to": next, "event": event}
	if event == "complete" {
		// 闸门结论进审计链：一次「整批打回」必须能在事后被解释成「契约测试/冒烟没过」，
		// 而不是一条没有理由的 ROUTING。
		fields["integration_verdict"] = string(verdict)
		fields["independent_review"] = enforcedReview
		if next == domain.BusinessDone {
			if err = enforceCandidateTx(ctx, tx, realm, taskID, actor, enforcedReview, proof, fields); err != nil {
				return domain.DelegatedTask{}, err
			}
		}

		fields["batch_tasks"] = summary.Total + 1

	}
	detail, _ := json.Marshal(fields)
	if err := insertTaskAudit(ctx, tx, taskID, event, actor, detail); err != nil {
		return domain.DelegatedTask{}, err
	}
	if err := notifyParentTask(ctx, tx, task, "child_transition", actor, detail); err != nil {
		return domain.DelegatedTask{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return domain.DelegatedTask{}, err
	}
	return s.GetDelegationTask(ctx, realm, taskID)
}
