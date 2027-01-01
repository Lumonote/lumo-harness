package store

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestPlanCostAttribution(t *testing.T) {
	dsn := os.Getenv("LUMO_TEST_PG_DSN")
	if dsn == "" {
		t.Skip("LUMO_TEST_PG_DSN is required")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	exec := func(sql string) {
		t.Helper()
		if _, err := tx.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TEMP TABLE governance_delegation_tasks(id text,realm text,project_id text);
CREATE TEMP TABLE governance_progress_heads(realm text, task_id text,run_id text);
CREATE TEMP TABLE governance_task_runs(id text,task_id text,realm text,worker_id text,state text,attempt int,session_ref text);
CREATE TEMP TABLE usage_ledger(realm text,project_id text,session_ref text,cost_usd numeric,trace_id text,agent_id text,component_id text,feature text,cost_type text,tokens int);
INSERT INTO governance_delegation_tasks VALUES('a','tenant','p'),('b','tenant','p'),('foreign','tenant','p');
INSERT INTO governance_progress_heads VALUES('tenant','a','a-2'),('tenant','b','b-1');
INSERT INTO governance_task_runs VALUES
 ('a-1','a','tenant','agent:old','FAILED',1,'s'),('a-2','a','tenant','agent:new','COMPLETED',2,'s'),
 ('b-1','b','tenant','agent:new','COMPLETED',1,'private');
INSERT INTO usage_ledger VALUES
 ('tenant','p','s',0.25,'run:a-1','old','subagent-host','governed:a','llm.tokens',100),
 ('tenant','p','s',0.3,'run:a-2','new','subagent-host','governed:a','llm.tokens',200),
 ('tenant','p','s',0.1,'run:a-2','new','subagent-host','governed:a','llm.tokens',300),
 ('tenant','p','s',0.05,NULL,NULL,NULL,NULL,'other',0),
 ('tenant','p','private',0,NULL,NULL,NULL,NULL,'llm.tokens',0),
 ('tenant','p','s',800,'run:a-1','new','subagent-host','governed:a','llm.tokens',100),
 ('tenant','p','s',800,'run:a-1','old','subagent-host','governed:b','llm.tokens',100),
 ('tenant','p','s',800,'run:unknown','old','subagent-host','governed:a','llm.tokens',100),
 ('tenant','p','private',800,'run:a-2','new','subagent-host','governed:a','llm.tokens',100),
 ('other','p','s',800,'run:a-2','new','subagent-host','governed:a','llm.tokens',100),
 ('tenant','x','s',800,'run:a-2','new','subagent-host','governed:a','llm.tokens',100);`)
	read := func() map[string]PlanCosts {
		t.Helper()
		fees, err := planCosts(ctx, tx, []string{"a", "b"}, true)
		if err != nil || len(fees) != 2 {
			t.Fatal(fees, err)
		}
		return fees
	}
	data := read()
	a, b := data["a"], data["b"]
	if a.USD == nil || *a.USD != 0.70 || *a.CurrentUSD != 0.4 || *a.FailedUSD != 0.25 || *a.RetryUSD != 0.4 ||
		*a.TaskOnlyUSD != 0.05 || *a.Tokens != 600 || len(a.Runs) != 2 || a.Runs[1].Worker != "agent:old" ||
		a.Runs[0].Source != "trace" || *a.Runs[0].Tokens != 500 || *a.Runs[1].USD != 0.25 ||
		b.USD == nil || *b.USD != 0 || *b.Tokens != 0 || b.Runs[0].Source != "session" {
		t.Fatalf("exact, task-only and zero amounts %+v %+v", a, b)
	}
	// A new task outside the authorized set shares both sessions. Exact evidence
	// remains attributable. Neither unbound postings nor foreign runs may leak.
	exec(`INSERT INTO governance_task_runs VALUES ('x-1','foreign','tenant','secret','FAILED',1,'s'),('x-2','foreign','tenant','secret','FAILED',2,'private')`)
	data = read()
	a, b = data["a"], data["b"]
	if a.USD == nil || *a.USD != 0.65 || a.TaskOnlyUSD != nil || len(a.Runs) != 2 || b.USD != nil || b.Runs[0].Source != "shared_task" {
		t.Fatalf("cross-task costs %+v %+v", a, b)
	}
	exec(`INSERT INTO governance_task_runs SELECT 'a-'||i,'a','tenant','agent:new','FAILED',i,'' FROM generate_series(3,39)i`)
	a = read()["a"]
	if a.Attempts != 39 || len(a.Runs) != 32 || a.Runs[0].Attempt != 39 || a.Runs[0].Source != "no_session" || *a.USD != 0.65 {
		t.Fatalf("bounded details retain totals %+v", a)
	}
}
