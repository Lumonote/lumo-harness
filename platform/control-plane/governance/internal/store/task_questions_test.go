package store

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func questionCmd(actor, action string, n int, id string, rev int64) domain.QuestionCommand {
	return domain.QuestionCommand{Realm: "realm", User: actor, Action: action, OperationID: fmt.Sprintf("12345678-9abc-4def-8abc-%012d", n), RunID: "clarify-run-1", Attempt: 1, ID: id, ExpectedRevision: rev}
}

func newQuestion(t *testing.T, s *Store, n int) domain.QuestionReceipt {
	t.Helper()
	cmd := questionCmd("employee", "ask", n, "", 0)
	cmd.Text = "Which branch?"
	out, err := s.ActOnQuestion(context.Background(), "realm", "clarify", "employee", cmd)
	if err != nil || out.Status != "open" || out.Revision != 1 {
		t.Fatal(out, err)
	}
	return out
}

func TestQuestionConcurrentDeliveryAndReplay(t *testing.T) {
	ctx := context.Background()
	s := progressTestStore(t)
	seedResultTask(t, s, "clarify", "")
	q := newQuestion(t, s, 1)
	if newQuestion(t, s, 1) != q {
		t.Fatal("same operation created another question")
	}
	page, err := s.QuestionPage(ctx, "realm", "manager", "", "")
	if err != nil || len(page.Items) != 1 || page.Items[0].Answerer != "manager" || !reflect.DeepEqual(page.Items[0].Actions, []string{"answer", "offer"}) {
		t.Fatal(page, err)
	}
	var successes atomic.Int32
	var wg sync.WaitGroup
	for n := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cmd := questionCmd("manager", "answer", n+20, q.ID, 1)
			cmd.Text = "run full tests"
			_, err := s.ActOnQuestion(ctx, "realm", "clarify", "manager", cmd)
			if err == nil {
				successes.Add(1)
			} else if !errors.Is(err, ErrConflict) {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if successes.Load() != 1 {
		t.Fatal("concurrent replies", successes.Load())
	}
	if _, err = s.pool.Exec(ctx, `UPDATE governance_task_questions SET answered_at=clock_timestamp()-interval '6 minutes'`); err != nil {
		t.Fatal(err)
	}
	checkBacklog := func(want int64) {
		t.Helper()
		backlog, err := s.PendingQuestionAnswers(ctx)
		if err != nil || backlog.Pending != want || backlog.Overdue != want || (want > 0 && backlog.OldestSeconds < 360) || (want == 0 && backlog.OldestSeconds != 0) {
			t.Fatal("backlog", backlog, err)
		}
	}
	checkBacklog(1)
	if _, err = s.pool.Exec(ctx, `UPDATE governance_task_runs SET assigned_node_id='other'`); err != nil {
		t.Fatal(err)
	}
	checkBacklog(0)
	if _, err = s.pool.Exec(ctx, `UPDATE governance_task_runs SET assigned_node_id=(SELECT node_id FROM governance_task_questions)`); err != nil {
		t.Fatal(err)
	}
	page, err = s.QuestionPage(ctx, "realm", "employee", "clarify", "")
	if err != nil || !page.CanAsk || len(page.Items) != 1 || page.Items[0].Answer != "run full tests" || page.Items[0].Status != "answered" || !page.Items[0].Reminder {
		t.Fatal(page, err)
	}
	act := func(actor, action string, n int, rev int64, want error) domain.QuestionReceipt {
		t.Helper()
		cmd := questionCmd(actor, action, n, q.ID, rev)
		out, err := s.ActOnQuestion(ctx, "realm", "clarify", actor, cmd)
		if !errors.Is(err, want) {
			t.Fatalf("%s committed unexpectedly: %+v %v", action, out, err)
		}
		return out
	}
	act("manager", "claim", 2, 2, ErrForbidden)
	act("employee", "consume", 3, 2, ErrForbidden)
	claim := act("employee", "claim", 4, 2, nil)
	checkBacklog(1)
	act("employee", "consume", 5, 3, nil)
	checkBacklog(0)
	if replay := act("employee", "claim", 4, 2, nil); replay != claim {
		t.Fatal("replayed command changed receipt")
	}
	act("employee", "resume", 4, 4, ErrConflict)
	page, err = s.QuestionPage(ctx, "realm", "employee", "", "")
	if err != nil || len(page.Items) != 1 || page.Items[0].Status != "consumed" || page.Items[0].Reminder {
		t.Fatal(page, err)
	}
	if r := act("employee", "resume", 6, 4, nil); r.Status != "resumed" {
		t.Fatal(r)
	}
	var count int
	if err = s.pool.QueryRow(ctx, `SELECT count(*) FROM governance_task_question_operations`).Scan(&count); err != nil || count != 5 {
		t.Fatal(count, err)
	}
	var unchanged bool
	if err = s.pool.QueryRow(ctx, `SELECT state='RUNNING' AND business_state='EXECUTING'
    AND NOT EXISTS(SELECT FROM governance_task_results)
    AND NOT EXISTS(SELECT FROM governance_task_audit WHERE detail::text LIKE '%run full tests%')
    FROM governance_delegation_tasks WHERE id='clarify'`).Scan(&unchanged); err != nil || !unchanged {
		t.Fatal("question affected delivery or leaked text", err)
	}
}

func transferredQuestion(t *testing.T, s *Store) (domain.QuestionReceipt, domain.QuestionCommand) {
	t.Helper()
	ctx := context.Background()
	seedResultTask(t, s, "clarify", "")
	_, err := s.pool.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name,status) VALUES ('realm','peer','Peer','active');
    INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES ('realm','peer','progress-writer','manager');
    CREATE TABLE projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);
    CREATE TABLE project_members(project_id TEXT,user_id TEXT,role TEXT,PRIMARY KEY(project_id,user_id));
    INSERT INTO projects VALUES ('p','realm','active');
    INSERT INTO project_members VALUES ('p','employee','editor'),('p','manager','owner'),('p','peer','editor');
    UPDATE governance_delegation_tasks SET project_id='p' WHERE id='clarify';`)
	if err != nil {
		t.Fatal(err)
	}
	q := newQuestion(t, s, 1)
	offer := questionCmd("manager", "offer", 2, q.ID, 1)
	offer.TargetUserID = "peer"
	if _, err := s.ActOnQuestion(ctx, "realm", "clarify", "manager", offer); !errors.Is(err, ErrForbidden) {
		t.Fatal("shared project did not imply task authority", err)
	}
	grant := domain.TaskCollaborator{SubjectType: "user", SubjectID: "peer", Access: "contributor"}
	if err := s.ReplaceTaskCollaborators(ctx, "realm", "clarify", "manager", []domain.TaskCollaborator{grant}, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ActOnQuestion(ctx, "realm", "clarify", "manager", offer); err != nil {
		t.Fatal(err)
	}
	page, err := s.QuestionPage(ctx, "realm", "peer", "", "")
	if err != nil || len(page.Items) != 1 || !reflect.DeepEqual(page.Items[0].Actions, []string{"accept", "decline"}) {
		t.Fatal(page, err)
	}
	accept := questionCmd("peer", "accept", 3, q.ID, 2)
	accepted, err := s.ActOnQuestion(ctx, "realm", "clarify", "peer", accept)
	if err != nil || accepted.Revision != 3 {
		t.Fatal(accepted, err)
	}
	return accepted, accept
}

func TestQuestionConcurrentAnswersAfterTransfer(t *testing.T) {
	ctx := context.Background()
	s := progressTestStore(t)
	q, _ := transferredQuestion(t, s)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i, actor := range []string{"manager", "peer"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cmd := questionCmd(actor, "answer", 10+i, q.ID, q.Revision)
			cmd.Text = "reply from " + actor
			<-start
			out, err := s.ActOnQuestion(ctx, "realm", "clarify", actor, cmd)
			if actor == "peer" {
				if err != nil || out.Status != "answered" || out.Revision != q.Revision+1 {
					t.Errorf("new owner: %+v %v", out, err)
				}
			} else if !errors.Is(err, ErrConflict) && !errors.Is(err, ErrForbidden) {
				t.Errorf("old owner: %+v %v", out, err)
			}
		}()
	}
	close(start)
	wg.Wait()
	var answer string
	var receipts int
	err := s.pool.QueryRow(ctx, `SELECT answer, (SELECT count(*) FROM governance_task_question_operations
		WHERE question_id=q.id AND action='answer') FROM governance_task_questions q WHERE id=$1`, q.ID).Scan(&answer, &receipts)
	if err != nil || answer != "reply from peer" || receipts != 1 {
		t.Fatal(answer, receipts, err)
	}
}

func TestQuestionTransferRevocationAndStaleRun(t *testing.T) {
	ctx := context.Background()
	s := progressTestStore(t)
	q, accept := transferredQuestion(t, s)
	exec := func(sql string) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	old := questionCmd("manager", "answer", 4, q.ID, 3)
	old.Text = "too late"
	if _, err := s.ActOnQuestion(ctx, "realm", "clarify", "manager", old); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	exec(`DELETE FROM project_members WHERE user_id='peer'`)
	if _, err := s.ActOnQuestion(ctx, "realm", "clarify", "peer", accept); !errors.Is(err, ErrForbidden) {
		t.Fatal("revoked member replay", err)
	}
	page, err := s.QuestionPage(ctx, "realm", "peer", "", "")
	if err != nil || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
	exec(`INSERT INTO project_members VALUES ('p','peer','editor')`)
	failure := resultFor("clarify")
	failure.State = domain.DelegationFailed
	if _, err = s.RecordTaskResult(ctx, "realm", failure, "runtime"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.CreateNextTaskRun(ctx, "realm", "clarify", domain.TaskRun{ID: "other", WorkerID: "user:employee", State: domain.DelegationRunning}); err != nil {
		t.Fatal(err)
	}
	page, err = s.QuestionPage(ctx, "realm", "peer", "", "")
	if err != nil || len(page.Items) != 1 || page.Items[0].Status != "stale" || len(page.Items[0].Actions) != 0 {
		t.Fatal(page, err)
	}
	old.User = "peer"
	if _, err = s.ActOnQuestion(ctx, "realm", "clarify", "peer", old); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	old.RunID = "other"
	old.Attempt = 2
	if _, err = s.ActOnQuestion(ctx, "realm", "clarify", "peer", old); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestQuestionCursorAndScope(t *testing.T) {
	ctx := context.Background()
	s := progressTestStore(t)
	seedResultTask(t, s, "clarify", "")
	for n := range 26 {
		newQuestion(t, s, n)
	}
	page, err := s.QuestionPage(ctx, "realm", "employee", "", "")
	if err != nil || len(page.Items) != 25 || page.NextCursor == "" {
		t.Fatal(len(page.Items), err)
	}
	more, err := s.QuestionPage(ctx, "realm", "employee", "", page.NextCursor)
	if err != nil || len(more.Items) != 1 || more.NextCursor != "" || more.Items[0].ID == page.Items[24].ID {
		t.Fatal(more, err)
	}
	if _, err = s.QuestionPage(ctx, "realm", "manager", "", page.NextCursor); !errors.Is(err, ErrBadRequest) {
		t.Fatal("other actor cursor accepted", err)
	}
	if _, err = s.QuestionPage(ctx, "realm", "employee", "clarify", page.NextCursor); !errors.Is(err, ErrBadRequest) {
		t.Fatal("other scope cursor accepted", err)
	}
}

func TestQuestionCancelAndIneligibleExecutor(t *testing.T) {
	ctx := context.Background()
	s := progressTestStore(t)
	seedResultTask(t, s, "clarify", "")
	q := newQuestion(t, s, 1)
	cancel := questionCmd("employee", "cancel", 2, q.ID, 1)
	r, err := s.ActOnQuestion(ctx, "realm", "clarify", "employee", cancel)
	if err != nil || r.Status != "cancelled" {
		t.Fatal(r, err)
	}
	reply := questionCmd("manager", "answer", 3, q.ID, 1)
	reply.Text = "late"
	if _, err = s.ActOnQuestion(ctx, "realm", "clarify", "manager", reply); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if _, err = s.pool.Exec(ctx, `UPDATE governance_task_runs SET worker_id='agent:worker';
        UPDATE governance_delegation_tasks SET assignee_worker_id='agent:worker'`); err != nil {
		t.Fatal(err)
	}
	page, err := s.QuestionPage(ctx, "realm", "employee", "clarify", "")
	if err != nil || page.CanAsk || len(page.Items) != 1 || page.Items[0].Status != "stale" {
		t.Fatal(page, err)
	}
	question := questionCmd("employee", "ask", 4, "", 0)
	question.Text = "agent?"
	if _, err = s.ActOnQuestion(ctx, "realm", "clarify", "employee", question); !errors.Is(err, ErrForbidden) {
		t.Fatal("agent owner cannot impersonate worker", err)
	}
}
