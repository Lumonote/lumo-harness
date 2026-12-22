package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

// The admitted execution is on scheduler attempt 7 and business attempt 1.
// Deliberately use different numbers so accidental cross-domain joins fail.
func runtimeQuestionFixture(t *testing.T) (*Store, domain.RuntimeQuestionCommand) {
	t.Helper()
	s := progressTestStore(t)
	seedResultTask(t, s, "clarify", "")
	_, err := s.pool.Exec(context.Background(), `
 CREATE TABLE projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);
 CREATE TABLE project_members(project_id TEXT,user_id TEXT,role TEXT,PRIMARY KEY(project_id,user_id));
 INSERT INTO projects VALUES ('p','realm','active');
 INSERT INTO project_members VALUES ('p','employee','editor'),('p','manager','owner');
 UPDATE governance_delegation_tasks SET project_id='p',assignee_worker_id='agent:a',
  intent=E'/clarify Which currency?\\nProduce a budget summary',assigned_node_id='device-a',scheduler_task_id='clarify-run-1';
 UPDATE governance_task_runs SET worker_id='agent:a',session_ref='session',scheduler_task_id=id;
 INSERT INTO governance_agent_presets(realm,id,name,project_id,owner_user_id,provider,model_ref,max_concurrency)
  VALUES('realm','a','A','p','employee','provider','model',1);
 INSERT INTO governance_worker_heartbeats(realm,worker_id,node_id,instance_id,preset_revision,max_concurrency,status)
  VALUES('realm','agent:a','device-a','instance',1,1,'active');
 CREATE TABLE scheduler_tasks(task_id TEXT PRIMARY KEY,realm TEXT,node_id TEXT,worker_id TEXT,project_id TEXT,attempt INTEGER,state TEXT,deadline_ms BIGINT);
 INSERT INTO scheduler_tasks VALUES ('clarify-run-1','realm','device-a','agent:a','p',7,'RUNNING',0);
 CREATE TABLE scheduler_control_commands(task_id TEXT,attempt INTEGER,node_id TEXT,command TEXT);
 CREATE TABLE lumo_governed_executions(run_id TEXT PRIMARY KEY,realm TEXT,node_id TEXT,worker_id TEXT,project_id TEXT,instance_id TEXT,
  attempt INTEGER,result JSONB,execution JSONB,accepted_at TIMESTAMPTZ DEFAULT now());
 INSERT INTO lumo_governed_executions(run_id,realm,node_id,worker_id,project_id,instance_id,attempt,execution)
 SELECT t.scheduler_task_id,t.realm,t.assigned_node_id,t.assignee_worker_id,t.project_id,'instance',7,
  jsonb_build_object('task',to_jsonb(t),'preset',to_jsonb(p),'instanceId','instance','sessionRef','session','attempt',1,
   'runId',t.scheduler_task_id,'questionMode','platform-clarified-text-v1','questionToken','cc35684e-6327-4559-98b8-af1f2563b702')
 FROM governance_delegation_tasks t CROSS JOIN governance_agent_presets p;`)
	if err != nil {
		t.Fatal(err)
	}
	return s, domain.RuntimeQuestionCommand{TaskID: "clarify", RunID: "clarify-run-1", Attempt: 1, WorkerID: "agent:a", NodeID: "device-a", SessionRef: "session", InstanceID: "instance",
		QuestionToken: "cc35684e-6327-4559-98b8-af1f2563b702", Action: "ask", Text: "Which currency?", OperationID: "14317da2-5b5e-484f-b76d-0a0b6f883016"}
}

func workerQuestionStep(ask domain.RuntimeQuestionCommand, id, action string, rev int64, n int) domain.RuntimeQuestionCommand {
	ask.Text, ask.Action, ask.ID, ask.ExpectedRevision = "", action, id, rev
	ask.OperationID = fmt.Sprintf("ca08fa9d-a006-40c8-9344-%012d", n)
	return ask
}

func runtimeAnswerFixture(t *testing.T, s *Store, ask domain.RuntimeQuestionCommand) string {
	t.Helper()
	ctx := context.Background()
	q, err := s.RuntimeQuestion(ctx, "realm", ask)
	if err != nil || q.Status != "open" || q.Answer != "" {
		t.Fatal(q, err)
	}
	if r, err := s.RuntimeQuestion(ctx, "realm", ask); err != nil || r != q {
		t.Fatal("ask replay", r, err)
	}
	page, err := s.QuestionPage(ctx, "realm", "manager", "", "")
	if err != nil || len(page.Items) != 1 || page.Items[0].ExecutorKind != "runtime" || page.Items[0].AskedBy != "agent:a" {
		t.Fatal(page, err)
	}
	answer := questionCmd("manager", "answer", 11, q.ID, 1)
	answer.Text = "人民币"
	r, err := s.ActOnQuestion(ctx, "realm", ask.TaskID, "manager", answer)
	if err != nil || r.Status != "answered" {
		t.Fatal(r, err)
	}
	return q.ID
}

func TestRuntimeQuestionBoundDelivery(t *testing.T) {
	ctx := context.Background()
	s, ask := runtimeQuestionFixture(t)
	id := runtimeAnswerFixture(t, s, ask)
	poll := workerQuestionStep(ask, id, "poll", 0, 1)
	view, err := s.RuntimeQuestion(ctx, "realm", poll)
	if err != nil || view.Status != "answered" || view.Answer != "" || view.Revision != 2 {
		t.Fatal(view, err)
	}
	impersonate := questionCmd("employee", "claim", 19, id, 2)
	if _, err = s.ActOnQuestion(ctx, "realm", ask.TaskID, "employee", impersonate); !errors.Is(err, ErrForbidden) {
		t.Fatal("human receipt for agent input", err)
	}
	claims := make(chan domain.RuntimeQuestionCommand, 2)
	var wg sync.WaitGroup
	for n := range 2 {
		cmd := workerQuestionStep(ask, id, "claim", 2, 2+n)
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := s.RuntimeQuestion(ctx, "realm", cmd)
			if err == nil {
				if r.Answer != "人民币" || r.Status != "claimed" || r.Revision != 3 {
					t.Errorf("unexpected claim %+v", r)
				}
				claims <- cmd
			} else if !errors.Is(err, ErrConflict) {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if len(claims) != 1 {
		t.Fatal("claim count", len(claims))
	}
	claim := <-claims
	if r, err := New(s.pool).RuntimeQuestion(ctx, "realm", claim); err != nil || r.Answer != "人民币" {
		t.Fatal("claim replay after reconnect", r, err)
	}
	consume := workerQuestionStep(ask, id, "consume", 3, 5)
	consume.ClaimID, consume.AnswerSHA256 = claim.OperationID, runtimeAnswerDigest("wrong")
	if _, err = s.RuntimeQuestion(ctx, "realm", consume); !errors.Is(err, ErrConflict) {
		t.Fatal("wrong answer binding", err)
	}
	consume.AnswerSHA256 = runtimeAnswerDigest("人民币")
	for range 2 {
		r, err := s.RuntimeQuestion(ctx, "realm", consume)
		if err != nil || r.Status != "consumed" || r.Answer != "" || r.Revision != 4 {
			t.Fatal(r, err)
		}
	}
	if _, err = s.RuntimeQuestion(ctx, "realm", claim); !errors.Is(err, ErrConflict) {
		t.Fatal("reopened consumed answer", err)
	}
	resume := workerQuestionStep(ask, id, "resume", 4, 6)
	resume.ClaimID = consume.OperationID
	if _, err = s.RuntimeQuestion(ctx, "realm", resume); !errors.Is(err, ErrConflict) {
		t.Fatal("different claim", err)
	}
	resume.ClaimID = claim.OperationID
	r, err := s.RuntimeQuestion(ctx, "realm", resume)
	if err != nil || r.Status != "resumed" || r.Revision != 5 {
		t.Fatal(r, err)
	}
	var safe bool
	err = s.pool.QueryRow(ctx, `SELECT count(*)=4 AND NOT EXISTS(
  SELECT FROM governance_task_audit WHERE detail::text LIKE '%人民币%' OR detail::text LIKE '%'||$1::text||'%')
  FROM governance_runtime_question_operations`, ask.QuestionToken).Scan(&safe)
	if err != nil || !safe {
		t.Fatal("receipt journal or audit", err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	result := resultFor("clarify")
	result.SessionRef = "session"
	result.Output = json.RawMessage(`[{"type":"tool","text":"not allowed"}]`)
	if err = sealRunOutputTx(ctx, tx, "realm", result, true); !errors.Is(err, ErrConflict) {
		t.Fatal("non-text output", err)
	}
	result.Output = json.RawMessage(`[{"type":"text","text":"budget summary"}]`)
	if err = sealRunOutputTx(ctx, tx, "realm", result, true); err != nil {
		t.Fatal(err)
	}
	if err = tx.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM governance_run_output_manifests)`).Scan(&safe); err != nil || !safe {
		t.Fatal("certified clarified output", err)
	}
}

func TestRuntimeQuestionRevocationAndIdentity(t *testing.T) {
	ctx := context.Background()
	s, ask := runtimeQuestionFixture(t)
	for _, mutate := range []func(*domain.RuntimeQuestionCommand){
		func(c *domain.RuntimeQuestionCommand) { c.InstanceID = "replacement" },
		func(c *domain.RuntimeQuestionCommand) { c.SessionRef = "different" },
		func(c *domain.RuntimeQuestionCommand) { c.Attempt = 7 },
		func(c *domain.RuntimeQuestionCommand) { c.NodeID = "other" },
		func(c *domain.RuntimeQuestionCommand) { c.WorkerID = "agent:other" },
		func(c *domain.RuntimeQuestionCommand) { c.Action = "approve" },
		func(c *domain.RuntimeQuestionCommand) { c.QuestionToken = c.OperationID },
		func(c *domain.RuntimeQuestionCommand) { c.Text = "unplanned question" },
	} {
		c := ask
		mutate(&c)
		if _, err := s.RuntimeQuestion(ctx, "realm", c); err == nil {
			t.Fatal("accepted forged execution")
		}
	}
	exec := func(sql string) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE governance_agent_presets SET connector_ids='["external"]'`)
	if _, err := s.RuntimeQuestion(ctx, "realm", ask); !errors.Is(err, ErrForbidden) {
		t.Fatal("external tools", err)
	}
	exec(`UPDATE governance_agent_presets SET connector_ids='[]'`)
	id := runtimeAnswerFixture(t, s, ask)
	claim := workerQuestionStep(ask, id, "claim", 2, 20)
	if _, err := s.RuntimeQuestion(ctx, "realm", claim); err != nil {
		t.Fatal(err)
	}
	for _, change := range [][2]string{
		{`UPDATE governance_worker_heartbeats SET instance_id='new'`, `UPDATE governance_worker_heartbeats SET instance_id='instance'`},
		{`UPDATE governance_agent_presets SET status='disabled'`, `UPDATE governance_agent_presets SET status='active'`},
		{`DELETE FROM project_members WHERE user_id='manager'`, `INSERT INTO project_members VALUES('p','manager','owner')`},
		{`UPDATE scheduler_tasks SET attempt=8`, `UPDATE scheduler_tasks SET attempt=7`},
		{`INSERT INTO scheduler_control_commands VALUES ('clarify-run-1',7,'device-a','CANCEL')`, `DELETE FROM scheduler_control_commands`},
		{`UPDATE lumo_governed_executions SET result='{}'`, `UPDATE lumo_governed_executions SET result=NULL`},
	} {
		exec(change[0])
		if r, err := s.RuntimeQuestion(ctx, "realm", claim); err == nil || r.Answer != "" {
			t.Fatalf("%s admitted stale reply", change[0])
		}
		exec(change[1])
	}
	revoke := questionCmd("manager", "revoke", 21, id, 3)
	if r, err := s.ActOnQuestion(ctx, "realm", "clarify", "manager", revoke); err != nil || r.Status != "cancelled" {
		t.Fatal(r, err)
	}
	if r, err := s.RuntimeQuestion(ctx, "realm", claim); !errors.Is(err, ErrConflict) || r.Answer != "" {
		t.Fatal("stale replay", err)
	}
	consume := workerQuestionStep(ask, id, "consume", 3, 22)
	consume.ClaimID, consume.AnswerSHA256 = claim.OperationID, runtimeAnswerDigest("人民币")
	if _, err := s.RuntimeQuestion(ctx, "realm", consume); !errors.Is(err, ErrConflict) {
		t.Fatal("revoked consumption", err)
	}
}

func TestRuntimeQuestionRefusesFrozenInput(t *testing.T) {
	ctx := context.Background()
	s, ask := runtimeQuestionFixture(t)
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_run_execution_snapshots(run_id,realm,task_id,snapshot)
 VALUES('clarify-run-1','realm','clarify','{"output_profile":"platform-closed-text-v1"}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RuntimeQuestion(ctx, "realm", ask); !errors.Is(err, ErrConflict) {
		t.Fatal("allowed extra input on a frozen execution", err)
	}
}
