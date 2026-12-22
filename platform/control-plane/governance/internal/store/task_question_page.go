package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

const questionPageSize = 25

// Only mint outward-facing continuation tokens from a row that also passed
// the server's external policy, even when the database page ended in a denial.
func QuestionCursor(realm, actor, taskID string, last domain.TaskQuestion) (string, error) {
	_, identity, err := workforceBoundary(realm, actor, "questions:"+taskID, domain.WorkforceProgressFilter{}, "")
	if err != nil {
		return "", err
	}
	return encodeWorkforceCursor(identity, last.CreatedAt, last.ID), nil
}

// A question is private to the execution owner, current answerer and proposed
// recipient. Even a project admin cannot inspect it simply by knowing a task ID.
// Read status, offer state and reminders are projections, never acknowledgments.
func (s *Store) QuestionPage(ctx context.Context, realm, actor, taskID, cursor string) (domain.QuestionPage, error) {
	page := domain.QuestionPage{Realm: realm, User: actor, Items: []domain.TaskQuestion{}}
	boundary, identity, err := workforceBoundary(realm, actor, "questions:"+taskID, domain.WorkforceProgressFilter{}, cursor)
	if err != nil {
		return page, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return page, err
	}
	defer tx.Rollback(ctx)
	if err = requireCurrentArtifactRole(ctx, tx, realm, actor); err != nil {
		return page, err
	}
	err = requireCurrentProgressRole(ctx, tx, realm, actor)
	mayReport := err == nil
	if err != nil && !errors.Is(err, ErrForbidden) {
		return page, err
	}

	type scope struct {
		task     domain.DelegatedTask
		run      domain.TaskRun
		executor bool
		visible  bool
	}
	scopes := map[string]scope{}
	resolve := func(id string) (scope, error) {
		if result, ok := scopes[id]; ok {
			return result, nil
		}
		var result scope
		if err := authorizeCollaborationTx(ctx, tx, realm, id, actor, false, true); err != nil {
			if errors.Is(err, ErrForbidden) {
				scopes[id] = result
				return result, nil
			}
			return result, err
		}
		task, run, err := questionRun(ctx, tx, realm, id, false)
		if err != nil {
			return result, err
		}
		result = scope{task: task, run: run, visible: true, executor: mayReport && humanQuestionExecutor(task, run, actor)}
		scopes[id] = result
		return result, nil
	}
	if taskID != "" {
		info, err := resolve(taskID)
		if err != nil {
			return page, err
		}
		if !info.visible {
			return page, ErrForbidden
		}
		page.Requester, page.TaskTitle = info.task.RequesterUserID, info.task.Title
		if activeQuestionRun(info.task, info.run) {
			page.RunID, page.Attempt, page.CanAsk = info.run.ID, info.run.Attempt, info.executor
		}
	}
	// Page on immutable creation order. Never encode a revoked row in a cursor.
	for {
		rows, err := tx.Query(ctx, `SELECT id,task_id,run_id,attempt,worker_id,node_id,asked_by,answerer,offered_to,prompt,answer,
        revision,status,created_at,updated_at,executor_kind,session_ref,
        (status IN ('answered','claimed') AND answered_at<=clock_timestamp()-interval '5 minutes')
        FROM governance_task_questions
        WHERE realm=$1 AND ((executor_kind='human' AND asked_by=$2) OR answerer=$2 OR (offered_to<>'' AND offered_to=$2))
          AND ($3='' OR task_id=$3) AND ($4='' OR (created_at,id)<($5,$4))
        ORDER BY created_at DESC,id DESC LIMIT $6`, realm, actor, taskID, boundary.ID, boundary.Created, questionPageSize+1)
		if err != nil {
			return page, err
		}
		batch, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (domain.TaskQuestion, error) {
			var q domain.TaskQuestion
			err := row.Scan(&q.ID, &q.TaskID, &q.RunID, &q.Attempt, &q.WorkerID, &q.NodeID, &q.AskedBy, &q.Answerer, &q.OfferedTo,
				&q.Prompt, &q.Answer, &q.Revision, &q.Status, &q.CreatedAt, &q.UpdatedAt, &q.ExecutorKind, &q.RuntimeSession, &q.Reminder)
			return q, err
		})
		if err != nil {
			return page, err
		}
		for _, q := range batch {
			boundary.Created, boundary.ID = q.CreatedAt, q.ID
			info, err := resolve(q.TaskID)
			if err != nil {
				return page, err
			}
			if !info.visible {
				continue
			}
			if len(page.Items) == questionPageSize {
				last := page.Items[len(page.Items)-1]
				page.NextCursor = encodeWorkforceCursor(identity, last.CreatedAt, last.ID)
				return page, tx.Commit(ctx)
			}
			q.ProjectID, q.TaskTitle = info.task.ProjectID, info.task.Title
			run := info.run
			if !activeQuestionRun(info.task, run) || run.ID != q.RunID || run.Attempt != q.Attempt || !questionRecipientMatches(info.task, run, q) ||
				(q.ExecutorKind == "runtime" && q.RuntimeSession != run.SessionRef) {
				if q.ExecutorKind != "runtime" || (q.Status != "resumed" && q.Status != "cancelled") {
					q.Status, q.Reminder = "stale", false
				}
			}
			q.Actions = q.AvailableActions(actor, info.executor)
			page.Items = append(page.Items, q)
		}
		if len(batch) < questionPageSize+1 {
			return page, tx.Commit(ctx)
		}
	}
}

type QuestionBacklog struct {
	Pending       int64
	Overdue       int64
	OldestSeconds float64
}

// Use only active attempts, matching activeQuestionRun and questionRecipientMatches.
// A pending answer remains a backlog item across client disconnects or revocation.
// Reporting the global totals never reads its text or identifies a person.
func (s *Store) PendingQuestionAnswers(ctx context.Context) (QuestionBacklog, error) {
	var out QuestionBacklog
	err := s.pool.QueryRow(ctx, `SELECT count(*),
           count(*) FILTER (WHERE q.answered_at <= now() - interval '5 minutes'),
           greatest(0,extract(epoch FROM now() - min(q.answered_at)))
      FROM governance_task_questions q
      JOIN governance_task_runs r ON r.id=q.run_id AND r.realm=q.realm AND r.task_id=q.task_id
        AND r.attempt=q.attempt AND r.assigned_node_id=q.node_id AND r.worker_id=q.worker_id
      JOIN governance_delegation_tasks t ON t.id=q.task_id AND t.realm=q.realm
        AND t.assignee_worker_id=q.worker_id
     WHERE q.status IN ('answered','claimed')
       AND ((q.executor_kind='human' AND t.assignee_user_id=q.asked_by AND q.worker_id='user:'||q.asked_by) OR
            (q.executor_kind='runtime' AND r.session_ref=q.session_ref AND q.worker_id=q.asked_by
             AND t.state='RUNNING' AND r.state='RUNNING' AND t.business_state='EXECUTING'
             AND t.scheduler_task_id=r.id AND r.scheduler_task_id=r.id AND t.assigned_node_id=q.node_id))
       AND r.state IN ('ASSIGNED','QUEUED','RUNNING') AND t.state IN ('ASSIGNED','QUEUED','RUNNING')
       AND COALESCE(t.business_state,'') NOT IN ('DONE','ARCHIVED','REJECTED')
       AND NOT EXISTS (SELECT 1 FROM governance_task_runs later
                        WHERE later.realm=q.realm AND later.task_id=q.task_id AND later.attempt>q.attempt)`).
		Scan(&out.Pending, &out.Overdue, &out.OldestSeconds)
	return out, err
}
