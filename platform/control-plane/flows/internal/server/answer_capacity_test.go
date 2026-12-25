package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func newAnswerFixture(t *testing.T) (*pgxpool.Pool, *store.Store, store.ManualRun, domain.Definition, observability.CapacityPolicy) {
	t.Helper()
	_, pool, seed := newTestServer(t)
	seed("p", map[string]string{"author": "owner"})
	st := store.New(pool)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `CREATE TABLE governance_users(realm text,id text,primary_dept_id text,status text);
 CREATE TABLE governance_user_roles(realm text,user_id text,role_id text,expires_at timestamptz);
 CREATE TABLE governance_roles(realm text,id text,status text);
 CREATE TABLE project_automations(automation_id text,project_id text,flow_ref text,enabled bool,revision bigint default 1);
 INSERT INTO governance_users VALUES('r1','author','dept','active');
 INSERT INTO governance_roles VALUES('r1','editor','active');
 INSERT INTO governance_user_roles VALUES('r1','author','editor',NULL);
 INSERT INTO project_automations VALUES('daily','p','summarize',TRUE,1)`)
	if err != nil {
		t.Fatal(err)
	}
	def := json.RawMessage(`{"nodes":[{"id":"answer","operator":"llm.answer","config":{"waitForCapacity":true,"model":"m","instruction":"summarize"}}]}`)
	f, err := st.CreateFlow(ctx, "summarize", "p", "r1", "Summarize", "author", def)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = st.Transition(ctx, f.ID, domain.EventSubmit); err != nil {
		t.Fatal(err)
	}
	f, err = st.Review(ctx, f.ID, "reviewer", true, "")
	if err != nil {
		t.Fatal(err)
	}
	var trigger uint64
	if err = pool.QueryRow(ctx, `INSERT INTO flow_trigger_outbox(realm,event_name,payload) VALUES('r1','daily','"sample"') RETURNING id`).Scan(&trigger); err != nil {
		t.Fatal(err)
	}
	ok, err := st.StartTriggerRun(ctx, trigger, "daily", f.ID, f.Version)
	if err != nil || !ok {
		t.Fatal(ok, err)
	}
	run, err := st.TriggerRun(ctx, trigger, "daily")
	if err != nil {
		t.Fatal(err)
	}
	policy, err := observability.NewCapacityPolicy("auto", strings.Repeat("s", 32), "token")
	if err != nil {
		t.Fatal(err)
	}
	var definition domain.Definition
	if err = json.Unmarshal(def, &definition); err != nil {
		t.Fatal(err)
	}
	return pool, st, run, definition, policy
}

// The fake gateway never starts work; it asks the recorded worker to re-check.
func TestAnswerCapacityStopsOnDisabledAutomation(t *testing.T) {
	pool, st, run, definition, policy := newAnswerFixture(t)
	ctx := context.Background()
	var count atomic.Int32
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count.Add(1)
		body, _ := io.ReadAll(r.Body)
		claim, err := policy.VerifyFlowAnswer(r, body)
		if err != nil || claim.Identity.UserID != "author" {
			t.Errorf("identity %v %v", claim, err)
		}
		if _, err = pool.Exec(ctx, "UPDATE project_automations SET enabled=false"); err != nil {
			t.Error(err)
		}
		w.Header().Set("X-Lumo-Capacity", "not-dispatched")
		w.Header().Set(observability.CapacityReceiptHeader, strings.Repeat("a", 32))
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(425)
		fmt.Fprint(w, `{"error":"capacity_wait"}`)
	}))
	defer remote.Close()
	runtime := engine.New(engine.RuntimeConfig{LLMURL: remote.URL, ControlToken: "token", Capacity: policy})
	final, err := runtime.RunDurable(engine.WithWakeTrace(ctx, domain.WakeTrace(run.TriggerID)), st, run, &definition, "sample")
	if err != nil || final.Status != "failed" || count.Load() != 1 || !strings.Contains(final.Error, store.ErrRunFinalized.Error()) {
		t.Fatal(final, count.Load(), err)
	}
}

// Started only by TestAnswerCapacityProcessRecovery. The parent terminates this
// copy of the test binary without letting the recorder perform graceful cleanup.
func TestAnswerCapacityChildWorker(t *testing.T) {
	if os.Getenv("LUMO_TEST_ANSWER_WORKER") != "1" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, os.Getenv("LUMO_TEST_ANSWER_DSN"))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	runID, err := strconv.ParseInt(os.Getenv("LUMO_TEST_ANSWER_RUN"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	st := store.New(pool)
	run, err := st.RunExecution(ctx, "r1", "summarize", runID)
	if err != nil {
		t.Fatal(err)
	}
	var def domain.Definition
	if err = json.Unmarshal(run.Definition, &def); err != nil {
		t.Fatal(err)
	}
	policy, err := observability.NewCapacityPolicy("auto", strings.Repeat("s", 32), "token")
	if err != nil {
		t.Fatal(err)
	}
	worker := engine.New(engine.RuntimeConfig{LLMURL: os.Getenv("LUMO_TEST_ANSWER_URL"), Capacity: policy, ControlToken: "token"})
	final, err := worker.RunDurable(engine.WithWakeTrace(ctx, domain.WakeTrace(run.TriggerID)), st, run.ManualRun, &def, run.Input)
	t.Fatalf("child unexpectedly returned before termination: status=%s err=%v", final.Status, err)
}

func TestAnswerCapacityProcessRecovery(t *testing.T) {
	for _, scenario := range []string{"recover", "sent_unknown", "revoked", "revision", "changed_input", "expired", "unknown_sibling", "lost_again"} {
		t.Run(scenario, func(t *testing.T) {
			pool, st, run, _, policy := newAnswerFixture(t)
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			var calls atomic.Int32
			var operation atomic.Value
			const receipt = "abcdef0123456789abcdef0123456789"
			sent := make(chan struct{}, 1)
			remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				claim, err := policy.VerifyFlowAnswer(r, raw)
				if err != nil || claim.Identity.UserID != "author" {
					t.Error("bad request identity", err)
					w.WriteHeader(403)
					return
				}
				if calls.Add(1) == 1 {
					operation.Store(claim.Operation)
					delay := "5"
					if scenario == "sent_unknown" || scenario == "recover" {
						delay = "1"
					}
					w.Header().Set("Retry-After", delay)
					w.Header().Set("X-Lumo-Capacity", "not-dispatched")
					w.Header().Set(observability.CapacityReceiptHeader, receipt)
					w.WriteHeader(http.StatusTooEarly)
					fmt.Fprint(w, `{"error":"capacity_wait"}`)
					return
				}
				if claim.Receipt != receipt || claim.Operation != operation.Load() || r.URL.Path != observability.FlowAnswerResumePath {
					t.Error("resume did not use the unchanged operation and one-use receipt")
					w.WriteHeader(409)
					return
				}
				if scenario == "sent_unknown" {
					select {
					case sent <- struct{}{}:
					default:
					}
					select {
					case <-r.Context().Done():
					case <-ctx.Done():
					}
					return
				}
				fmt.Fprint(w, `{"ok":true}`)
			}))
			defer remote.Close()

			// Use the fixture's search_path so the child cannot reach another test schema.
			var log bytes.Buffer
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestAnswerCapacityChildWorker$")
			cmd.Env = append(os.Environ(), "LUMO_TEST_ANSWER_WORKER=1", "LUMO_TEST_ANSWER_DSN="+pool.Config().ConnString(), "LUMO_TEST_ANSWER_URL="+remote.URL, "LUMO_TEST_ANSWER_RUN="+strconv.FormatInt(run.ID, 10))
			cmd.Stdout = &log
			cmd.Stderr = &log
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if cmd.ProcessState == nil {
					_ = cmd.Process.Kill()
					_ = cmd.Wait()
				}
				if t.Failed() {
					t.Log(log.String())
				}
			}()
			var persisted bool
			for !persisted {
				err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM flow_answer_waits WHERE run_id=$1 AND receipt=$2 AND generation=$3)`, run.ID, receipt, run.Generation).Scan(&persisted)
				if err != nil {
					t.Fatal(err)
				}
				if !persisted {
					time.Sleep(20 * time.Millisecond)
				}
			}
			if scenario == "sent_unknown" {
				select {
				case <-sent:
				case <-ctx.Done():
					t.Fatal("resumed request never reached provider")
				}
			}
			if err := cmd.Process.Kill(); err != nil {
				t.Fatal(err)
			}
			if err := cmd.Wait(); err == nil {
				t.Fatal("child exited without interruption")
			}

			sql := func(query string, args ...any) {
				t.Helper()
				if _, err := pool.Exec(ctx, query, args...); err != nil {
					t.Fatal(err)
				}
			}
			if scenario != "recover" {
				// Keep the real timer in the success case. Other cases advance only the
				// isolated fixture's recovery lease, never the worker's expiry policy.
				sql(`UPDATE flow_answer_waits SET recover_after=clock_timestamp()-interval '1 second'`)
			}
			switch scenario {
			case "revoked":
				sql("UPDATE project_automations SET enabled=false")
			case "revision":
				sql("UPDATE project_automations SET revision=revision+1")
			case "changed_input":
				sql(`UPDATE flow_trigger_outbox SET payload='"different"'`)
			case "expired":
				sql(`UPDATE flow_answer_waits SET deadline=clock_timestamp()-interval '1 second'`)
			case "unknown_sibling":
				sql(`INSERT INTO flow_manual_node_attempts(run_id,node_id,operator,status,generation) VALUES($1,'other','connector.invoke','unknown',$2)`, run.ID, run.Generation)
			case "lost_again":
				lost, err := st.ClaimAnswerWait(ctx)
				if err != nil || lost == nil {
					t.Fatal("first claimant failed", err)
				}
				if err = st.ConsumeAnswerWait(ctx, run.ID, run.Generation, lost.Wait); err == nil {
					t.Fatal("old owner consumed checkpoint")
				}
				sql(`UPDATE flow_answer_waits SET recover_after=clock_timestamp()-interval '1 second'`)
			}
			for _, mode := range []string{"off", "shadow"} {
				inactive, err := observability.NewCapacityPolicy(mode, strings.Repeat("s", 32), "token")
				if err != nil {
					t.Fatal(err)
				}
				unused, err := engine.New(engine.RuntimeConfig{LLMURL: remote.URL, ControlToken: "token", Capacity: inactive}).RecoverAnswerWait(ctx, st)
				if err != nil || unused.ID != 0 {
					t.Fatal("inactive mode claimed work", mode, unused.ID, err)
				}
			}
			if scenario == "recover" {
				var due bool
				for !due {
					if err := pool.QueryRow(ctx, `SELECT recover_after<=clock_timestamp() FROM flow_answer_waits WHERE run_id=$1`, run.ID).Scan(&due); err != nil {
						t.Fatal(err)
					}
					if !due {
						time.Sleep(25 * time.Millisecond)
					}
				}
			}
			type result struct {
				run store.ManualRun
				err error
			}
			results := make(chan result, 2)
			for i := 0; i < 2; i++ {
				go func() {
					worker := engine.New(engine.RuntimeConfig{LLMURL: remote.URL, ControlToken: "token", Capacity: policy})
					r, err := worker.RecoverAnswerWait(ctx, store.New(pool))
					results <- result{r, err}
				}()
			}
			var finished store.ManualRun
			var owners int
			for i := 0; i < 2; i++ {
				outcome := <-results
				if outcome.err != nil {
					t.Fatal(outcome.err)
				}
				if outcome.run.ID != 0 {
					owners++
					finished = outcome.run
				}
			}
			switch scenario {
			case "recover", "lost_again":
				if owners != 1 || finished.Status != "succeeded" || finished.Generation <= run.Generation || calls.Load() != 2 || len(finished.Nodes) != 1 || finished.Nodes[0].Attempt != 1 {
					t.Fatalf("unexpected resumed outcome: owners=%d calls=%d run=%+v", owners, calls.Load(), finished)
				}
			case "sent_unknown":
				if owners != 0 || calls.Load() != 2 {
					t.Fatal("ambiguous dispatch retried", owners, calls.Load())
				}
				var pending int
				if err := pool.QueryRow(ctx, `SELECT count(*) FROM flow_answer_waits`).Scan(&pending); err != nil || pending != 0 {
					t.Fatal("checkpoint survived dispatch", pending, err)
				}
			case "expired", "unknown_sibling":
				if owners != 0 || calls.Load() != 1 {
					t.Fatal("ineligible run resumed", owners, calls.Load())
				}
			default:
				if owners != 1 || finished.Status != "failed" || calls.Load() != 1 {
					t.Fatal("invalid recovery did not fail closed", owners, calls.Load(), finished.Status)
				}
			}
		})
	}
}
