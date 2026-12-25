package server_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/server"
	"github.com/lumo-harness/platform/flows/internal/store"
)

func TestHumanWaitSurvivesRestartAndResumesWithoutRepeatingEffect(t *testing.T) {
	testDSN(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"task": map[string]any{"id": "task", "realm": "r1", "project_id": "p", "requester_user_id": "author"}, "run": map[string]any{"id": "run", "realm": "r1", "task_id": "task", "worker_id": "agent:worker"}})
	}))
	defer upstream.Close()
	config := engine.RuntimeConfig{GovernanceURL: upstream.URL, ControlToken: "token"}
	ts, pool, seed := newTestServer(t, config)
	seed("p", map[string]string{"author": "owner", "reviewer": "editor", "other": "editor"})
	st := store.New(pool)
	ctx := context.Background()
	def := json.RawMessage(`{"nodes":[{"id":"effect","operator":"delegation.create","config":{"projectId":"p","assigneeWorkerId":"agent:worker","intent":"analyze"}},{"id":"review","operator":"human.approval","config":{"title":"Confirm the result","approverUsers":["reviewer"]}},{"id":"done","operator":"echo"}],"edges":[{"from":"effect","to":"review"},{"from":"review","to":"done"}]}`)
	f, err := st.CreateFlow(ctx, "durable-wait", "p", "r1", "Wait", "author", def)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = st.Transition(ctx, f.ID, domain.EventSubmit); err != nil {
		t.Fatal(err)
	}
	if _, err = st.Review(ctx, f.ID, "reviewer", true, ""); err != nil {
		t.Fatal(err)
	}
	response, body := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{}}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
	if response.StatusCode != 202 {
		t.Fatalf("wait: %d %s", response.StatusCode, body)
	}
	id := response.Header.Get("X-Lumo-Flow-Run")
	path := fmt.Sprintf("/v1/flows/%s/runs/%s", f.ID, id)
	receipt := readManualResult(t, ts.URL+path+"/result")
	if receipt.Status != "waiting" || len(receipt.Nodes) != 2 || receipt.Nodes[1].Status != "waiting" {
		t.Fatalf("waiting receipt: %+v", receipt)
	}
	// Long human waits are not active executions and must not expire.
	if _, err := pool.Exec(ctx, `UPDATE flow_runs SET claimed_at=0 WHERE id=$1`, receipt.ID); err != nil {
		t.Fatal(err)
	}
	if err := store.New(pool).Init(ctx); err != nil {
		t.Fatal(err)
	}
	if held := readManualResult(t, ts.URL+path+"/result"); held.Status != "waiting" {
		t.Fatalf("long wait expired: %+v", held)
	}
	// New store and engine simulate a process restart; no in-memory continuation.
	mux := http.NewServeMux()
	server.New(store.New(pool), nil, engine.New(config)).Register(mux)
	restarted := httptest.NewServer(mux)
	defer restarted.Close()
	for _, who := range []string{"author", "other"} {
		r, b := do(t, "POST", restarted.URL+path+"/nodes/review/decision", `{"attempt":1,"decision":"approve"}`, auth(who, "r1", nil))
		if r.StatusCode != 403 {
			t.Fatalf("unauthorized %s: %d %s", who, r.StatusCode, b)
		}
	}
	response, body = do(t, "POST", restarted.URL+path+"/resume", `{}`, auth("author", "r1", nil))
	if response.StatusCode != 409 {
		t.Fatalf("resume before decision: %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", restarted.URL+path+"/nodes/review/decision", `{"attempt":1,"decision":"approve"}`, auth("reviewer", "r1", nil))
	if response.StatusCode != 200 {
		t.Fatalf("decision: %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", restarted.URL+path+"/resume", `{}`, auth("reviewer", "r1", nil))
	if response.StatusCode != 403 {
		t.Fatalf("approver execution identity: %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", restarted.URL+path+"/resume", `{}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
	if response.StatusCode != 200 {
		t.Fatalf("resume: %d %s", response.StatusCode, body)
	}
	result := readManualResult(t, restarted.URL+path+"/result")
	if result.Status != "succeeded" || result.Generation != 2 || len(result.Nodes) != 3 || calls.Load() != 1 {
		t.Fatalf("repeat effect or lost receipt: %+v calls=%d", result, calls.Load())
	}
	response, _ = do(t, "POST", restarted.URL+path+"/resume", `{}`, auth("author", "r1", nil))
	if response.StatusCode != 409 {
		t.Fatal("completed run resumed")
	}
}

func publishDurableFlow(t *testing.T, st *store.Store, id string, definition json.RawMessage) *domain.Flow {
	t.Helper()
	ctx := context.Background()
	f, err := st.CreateFlow(ctx, id, "p", "r1", id, "author", definition)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = st.Transition(ctx, f.ID, domain.EventSubmit); err != nil {
		t.Fatal(err)
	}
	if _, err = st.Review(ctx, f.ID, "reviewer", true, ""); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestSafeRetryIsExplicitAndFenced(t *testing.T) {
	testDSN(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			http.Error(w, "temporary", 503)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "value": "done"})
	}))
	defer upstream.Close()
	ts, pool, seed := newTestServer(t, engine.RuntimeConfig{KnowledgeURL: upstream.URL, ControlToken: "token", IdentitySecret: strings.Repeat("s", 32)})
	seed("p", map[string]string{"author": "owner", "reviewer": "editor"})
	st := store.New(pool)
	f := publishDurableFlow(t, st, "safe-retry", json.RawMessage(`{"nodes":[{"id":"a","operator":"echo"},{"id":"b","operator":"knowledge.query","config":{"text":"query"},"retry":{"maxAttempts":2}},{"id":"done","operator":"echo"}],"edges":[{"from":"a","to":"b"},{"from":"b","to":"done"}]}`))
	response, body := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{}}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
	if response.StatusCode != 422 {
		t.Fatalf("failure: %d %s", response.StatusCode, body)
	}
	path := fmt.Sprintf("/v1/flows/%s/runs/%s", f.ID, response.Header.Get("X-Lumo-Flow-Run"))
	response, _ = do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", nil))
	if response.StatusCode != 409 {
		t.Fatal("failure implicitly retried")
	}
	response, body = do(t, "POST", ts.URL+path+"/retry", `{"nodeId":"b","attempt":1}`, auth("author", "r1", nil))
	if response.StatusCode != 200 {
		t.Fatalf("explicit retry: %d %s", response.StatusCode, body)
	}
	response, _ = do(t, "POST", ts.URL+path+"/retry", `{"nodeId":"b","attempt":1}`, auth("author", "r1", nil))
	if response.StatusCode != 409 {
		t.Fatal("stale retry was accepted")
	}
	// Current membership, not the frozen launch permission, controls recovery.
	_, err := pool.Exec(context.Background(), `UPDATE project_members SET role='viewer' WHERE project_id='p' AND user_id='author'`)
	if err != nil {
		t.Fatal(err)
	}
	response, _ = do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", nil))
	if response.StatusCode != 403 {
		t.Fatal("revoked user resumed")
	}
	_, err = pool.Exec(context.Background(), `UPDATE project_members SET role='owner' WHERE project_id='p' AND user_id='author'`)
	if err != nil {
		t.Fatal(err)
	}
	statuses := make(chan int, 2)
	for i := 0; i < 2; i++ {
		go func() {
			r, _ := do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
			statuses <- r.StatusCode
		}()
	}
	a, b := <-statuses, <-statuses
	if !(a == 200 && b == 409 || b == 200 && a == 409) {
		t.Fatalf("concurrent resume %d %d", a, b)
	}
	run := readManualResult(t, ts.URL+path+"/result")
	if run.Status != "succeeded" || len(run.Nodes) != 4 || calls.Load() != 2 {
		t.Fatalf("retry did not preserve successes: %+v calls=%d", run, calls.Load())
	}
	if err := st.FinishNode(context.Background(), run.ID, 1, "b", "succeeded", json.RawMessage(`"late"`), nil); err != store.ErrRunFinalized {
		t.Fatalf("old worker wrote receipt: %v", err)
	}
}

func TestConnectorAskResumeBindsTrustedPayloadAndUnknownCannotRetry(t *testing.T) {
	for _, unknown := range []bool{false, true} {
		t.Run(fmt.Sprintf("unknown=%t", unknown), func(t *testing.T) {
			testDSN(t)
			var calls atomic.Int32
			var firstKey string
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "GET" {
					writeApprovalFixture(w, "approval", "frozen", "write", "approved", time.Now().Add(time.Hour))
					return
				}
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				call := calls.Add(1)
				key, _ := body["idempotencyKey"].(string)
				if call == 1 {
					firstKey = key
				}
				if key == "" || key == "forged" || key != firstKey || body["operation"] != "write" || r.URL.Path != "/connectors/frozen/invoke" {
					t.Errorf("untrusted invocation: %v path=%s", body, r.URL.Path)
				}
				if unknown {
					w.WriteHeader(409)
					_, _ = w.Write([]byte(`{"code":"connector_outcome_unknown","execution":{"id":"effect","state":"unknown"}}`))
					return
				}
				if call == 1 {
					if body["approvalId"] != nil || body["compensates"] != nil {
						t.Errorf("forged authority: %v", body)
					}
					w.WriteHeader(428)
					_, _ = w.Write([]byte(`{"code":"approval_required","approval":{"id":"approval"},"ask":{"id":"approval"}}`))
					return
				}
				if body["approvalId"] != "approval" {
					t.Errorf("lost durable approval: %v", body)
				}
				_, _ = w.Write([]byte(`{"status":200,"body":"done","execution":{"id":"effect","state":"completed"}}`))
			}))
			defer upstream.Close()
			ts, pool, seed := newTestServer(t, engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"})
			seed("p", map[string]string{"author": "owner"})
			st := store.New(pool)
			f := publishDurableFlow(t, st, "connector-wait", json.RawMessage(`{"nodes":[{"id":"before","operator":"echo"},{"id":"write","operator":"connector.invoke","config":{"connectorId":"frozen","operation":"write"}},{"id":"after","operator":"echo"}],"edges":[{"from":"before","to":"write"},{"from":"write","to":"after"}]}`))
			response, body := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{"connectorId":"forged","operation":"forged","idempotencyKey":"forged","approvalId":"forged","compensates":"forged"}}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
			want := 202
			if unknown {
				want = 422
			}
			if response.StatusCode != want {
				t.Fatalf("connector run: %d %s", response.StatusCode, body)
			}
			path := fmt.Sprintf("/v1/flows/%s/runs/%s", f.ID, response.Header.Get("X-Lumo-Flow-Run"))
			receipt := readManualResult(t, ts.URL+path+"/result")
			if unknown {
				if receipt.Nodes[1].Status != "unknown" {
					t.Fatalf("unknown lost: %+v", receipt)
				}
				for _, action := range []struct{ path, body string }{{"/resume", `{}`}, {"/retry", `{"nodeId":"write","attempt":1}`}} {
					r, b := do(t, "POST", ts.URL+path+action.path, action.body, auth("author", "r1", nil))
					if r.StatusCode != 409 {
						t.Fatalf("unknown retried: %d %s", r.StatusCode, b)
					}
				}
				if calls.Load() != 1 {
					t.Fatal("unknown dispatched again")
				}
				return
			}
			response, body = do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
			if response.StatusCode != 200 {
				t.Fatalf("connector resume: %d %s", response.StatusCode, body)
			}
			receipt = readManualResult(t, ts.URL+path+"/result")
			if len(receipt.Nodes) != 3 || receipt.Status != "succeeded" || calls.Load() != 2 {
				t.Fatalf("connector receipts: %+v calls=%d", receipt, calls.Load())
			}
		})
	}
}

func TestTypedHumanInputKeepsWaitUntilValidDecision(t *testing.T) {
	ts, pool, seed := newTestServer(t)
	seed("p", map[string]string{"author": "owner", "reviewer": "editor", "other": "editor"})
	st := store.New(pool)
	f := publishDurableFlow(t, st, "typed-wait", json.RawMessage(`{"nodes":[{"id":"input","operator":"human.input","config":{"title":"Supply amount","approverUsers":["reviewer"]},"outputSchema":{"type":"object","properties":{"amount":{"type":"integer","minimum":1}},"required":["amount"],"additionalProperties":false}},{"id":"done","operator":"echo"}],"edges":[{"from":"input","to":"done"}]}`))
	response, body := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{"question":"How many?"}}`, auth("author", "r1", nil))
	if response.StatusCode != 202 {
		t.Fatalf("wait: %d %s", response.StatusCode, body)
	}
	path := fmt.Sprintf("/v1/flows/%s/runs/%s", f.ID, response.Header.Get("X-Lumo-Flow-Run"))
	response, body = do(t, "GET", ts.URL+path+"/waiting", "", auth("reviewer", "r1", nil))
	if response.StatusCode != 200 || !strings.Contains(body, "Supply amount") {
		t.Fatalf("assigned waiting view: %d %s", response.StatusCode, body)
	}
	response, _ = do(t, "GET", ts.URL+path+"/result", "", auth("reviewer", "r1", nil))
	if response.StatusCode != 404 {
		t.Fatal("reviewer read private full run")
	}
	response, _ = do(t, "GET", ts.URL+path+"/waiting", "", auth("other", "r1", nil))
	if response.StatusCode != 404 {
		t.Fatal("unassigned reviewer read waiting payload")
	}
	response, body = do(t, "POST", ts.URL+path+"/nodes/input/decision", `{"attempt":1,"decision":"complete","value":{"amount":0}}`, auth("reviewer", "r1", nil))
	if response.StatusCode != 422 {
		t.Fatalf("invalid typed input accepted: %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", ts.URL+path+"/nodes/input/decision", `{"attempt":1,"decision":"complete","value":{"amount":7}}`, auth("reviewer", "r1", nil))
	if response.StatusCode != 200 {
		t.Fatalf("input decision: %d %s", response.StatusCode, body)
	}
	response, _ = do(t, "POST", ts.URL+path+"/nodes/input/decision", `{"attempt":1,"decision":"complete","value":{"amount":8}}`, auth("reviewer", "r1", nil))
	if response.StatusCode != 409 {
		t.Fatal("duplicate decision changed result")
	}
	response, body = do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", nil))
	if response.StatusCode != 200 || !strings.Contains(body, `"amount":7`) {
		t.Fatalf("typed resume: %d %s", response.StatusCode, body)
	}
}

func TestAutomaticSourcesUseSameNodeLedger(t *testing.T) {
	ts, pool, seed := newTestServer(t)
	seed("p", map[string]string{"author": "owner", "reviewer": "editor"})
	st := store.New(pool)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `CREATE TABLE governance_users(realm TEXT,id TEXT,primary_dept_id TEXT,status TEXT);CREATE TABLE governance_roles(realm TEXT,id TEXT,status TEXT);CREATE TABLE governance_user_roles(realm TEXT,user_id TEXT,role_id TEXT,expires_at TIMESTAMPTZ);INSERT INTO governance_users VALUES('r1','author','d','active');INSERT INTO governance_roles VALUES('r1','manager','active');INSERT INTO governance_user_roles VALUES('r1','author','manager',NULL)`)
	if err != nil {
		t.Fatal(err)
	}
	definition := json.RawMessage(`{"nodes":[{"id":"a","operator":"echo"},{"id":"review","operator":"human.approval","config":{"title":"Review automatic input","approverUsers":["reviewer"]}},{"id":"done","operator":"echo"}],"edges":[{"from":"a","to":"review"},{"from":"review","to":"done"}]}`)
	f := publishDurableFlow(t, st, "automatic", definition)
	for _, source := range []string{"event", "cron"} {
		var triggerID uint64
		err = pool.QueryRow(ctx, `INSERT INTO flow_trigger_outbox(realm,event_name,payload,source,cron_automation_id) VALUES('r1',$1,'{"value":"automatic"}',$2,CASE WHEN $2='cron' THEN 'auto' ELSE NULL END) RETURNING id`, source, source).Scan(&triggerID)
		if err != nil {
			t.Fatal(err)
		}
		started, err := st.StartTriggerRun(ctx, triggerID, "auto", f.ID, 1)
		if err != nil || !started {
			t.Fatalf("automatic start: %v %v", started, err)
		}
		run, err := st.TriggerRun(ctx, triggerID, "auto")
		if err != nil {
			t.Fatal(err)
		}
		var def domain.Definition
		if err = json.Unmarshal(definition, &def); err != nil {
			t.Fatal(err)
		}
		finished, err := engine.New().RunDurable(ctx, st, run, &def, map[string]any{"value": "automatic"})
		if err != nil || finished.Status != "waiting" {
			t.Fatalf("automatic wait: %+v %v", finished, err)
		}
		if started, err = st.StartTriggerRun(ctx, triggerID, "auto", f.ID, 1); err != nil || started {
			t.Fatalf("waiting delivery restarted: %v %v", started, err)
		}
		path := fmt.Sprintf("/v1/flows/%s/runs/%d", f.ID, run.ID)
		receipt := readManualResult(t, ts.URL+path+"/result")
		if len(receipt.Nodes) != 2 {
			t.Fatalf("automatic receipts: %+v", receipt)
		}
		response, body := do(t, "POST", ts.URL+path+"/nodes/review/decision", `{"attempt":1,"decision":"approve"}`, auth("reviewer", "r1", nil))
		if response.StatusCode != 200 {
			t.Fatalf("automatic decision: %d %s", response.StatusCode, body)
		}
		response, body = do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", nil))
		if response.StatusCode != 200 {
			t.Fatalf("automatic resume: %d %s", response.StatusCode, body)
		}
		receipt = readManualResult(t, ts.URL+path+"/result")
		if len(receipt.Nodes) != 3 || receipt.Generation != 2 {
			t.Fatalf("automatic resume receipt: %+v", receipt)
		}
	}
}

func TestCompensationRequiresNewHumanDecisionAndNewConnectorApproval(t *testing.T) {
	testDSN(t)
	var calls atomic.Int32
	var sourceKey, undoKey string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			if strings.HasPrefix(r.URL.Path, "/approvals/") {
				writeApprovalFixture(w, "compensation-approval", "c", "undo", "approved", time.Now().Add(time.Hour))
				return
			}
			_, _ = w.Write([]byte(`{"id":"original-effect","connectorId":"c","state":"completed","investigations":[{"outcome":"effect_confirmed"}]}`))
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		calls.Add(1)
		key, _ := body["idempotencyKey"].(string)
		if body["operation"] == "write" {
			sourceKey = key
			_, _ = w.Write([]byte(`{"status":200,"execution":{"id":"original-effect","state":"completed"}}`))
			return
		}
		if body["operation"] != "undo" || body["compensates"] != "original-effect" || key == sourceKey {
			t.Errorf("unsafe compensation: %v", body)
		}
		if undoKey == "" {
			undoKey = key
			if body["approvalId"] != nil {
				t.Errorf("old approval leaked")
			}
			w.WriteHeader(428)
			_, _ = w.Write([]byte(`{"code":"approval_required","approval":{"id":"compensation-approval"}}`))
			return
		}
		if key != undoKey || body["approvalId"] != "compensation-approval" {
			t.Errorf("changed compensation intent: %v", body)
		}
		_, _ = w.Write([]byte(`{"status":200,"execution":{"id":"compensating-effect","state":"completed"}}`))
	}))
	defer upstream.Close()
	ts, pool, seed := newTestServer(t, engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"})
	seed("p", map[string]string{"author": "owner", "reviewer": "editor"})
	st := store.New(pool)
	f := publishDurableFlow(t, st, "compensate", json.RawMessage(`{"nodes":[{"id":"write","operator":"connector.invoke","config":{"connectorId":"c","operation":"write"}},{"id":"confirm","operator":"human.approval","config":{"title":"Confirm compensation","approverUsers":["reviewer"]}},{"id":"undo","operator":"connector.compensate","config":{"connectorId":"c","operation":"undo","sourceNode":"write","body":{"reason":"user-request"}}}],"edges":[{"from":"write","to":"confirm"},{"from":"confirm","to":"undo"}]}`))
	response, body := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{}}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
	if response.StatusCode != 202 || calls.Load() != 1 {
		t.Fatalf("compensation ran before human: %d %s calls=%d", response.StatusCode, body, calls.Load())
	}
	path := fmt.Sprintf("/v1/flows/%s/runs/%s", f.ID, response.Header.Get("X-Lumo-Flow-Run"))
	response, body = do(t, "POST", ts.URL+path+"/nodes/confirm/decision", `{"attempt":1,"decision":"approve"}`, auth("reviewer", "r1", nil))
	if response.StatusCode != 200 {
		t.Fatalf("compensation decision: %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
	if response.StatusCode != 202 || calls.Load() != 2 {
		t.Fatalf("missing independent gateway approval: %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
	if response.StatusCode != 200 || calls.Load() != 3 {
		t.Fatalf("compensation resume: %d %s calls=%d", response.StatusCode, body, calls.Load())
	}
	receipt := readManualResult(t, ts.URL+path+"/result")
	if len(receipt.Nodes) != 3 || receipt.Nodes[0].Status != "succeeded" {
		t.Fatalf("compensation changed original receipt: %+v", receipt)
	}
}

func TestInputMappingFailureHasNodeReceipt(t *testing.T) {
	ts, pool, seed := newTestServer(t)
	seed("p", map[string]string{"author": "owner"})
	st := store.New(pool)
	f := publishDurableFlow(t, st, "mapping-failure", json.RawMessage(`{"nodes":[{"id":"a","operator":"echo"},{"id":"b","operator":"echo","inputMapping":{"required":{"source":"a","path":"/missing"}}}],"edges":[{"from":"a","to":"b"}]}`))
	response, body := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{}}`, auth("author", "r1", nil))
	if response.StatusCode != 422 {
		t.Fatalf("mapping failure: %d %s", response.StatusCode, body)
	}
	receipt := readManualResult(t, ts.URL+response.Header.Get("Location"))
	if len(receipt.Nodes) != 2 || receipt.Nodes[1].Status != "failed" || !strings.Contains(receipt.Nodes[1].Error, "missing") {
		t.Fatalf("missing node diagnostic: %+v", receipt)
	}
}

func TestPreviewDryRunComputesPureNodesWithoutDispatchOrRun(t *testing.T) {
	testDSN(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); _, _ = w.Write([]byte(`{}`)) }))
	defer upstream.Close()
	ts, pool, seed := newTestServer(t, engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"})
	seed("p", map[string]string{"author": "owner", "viewer": "viewer"})
	st := store.New(pool)
	definition := json.RawMessage(`{"nodes":[{"id":"check","operator":"condition","config":{"path":"/execute","equals":true}},{"id":"pure","operator":"echo","inputMapping":{"value":{"source":"input","path":"/value"}}},{"id":"effect","operator":"connector.invoke","config":{"connectorId":"c","operation":"write"}},{"id":"after","operator":"echo"}],"edges":[{"from":"check","to":"pure","when":true},{"from":"check","to":"effect","when":false},{"from":"effect","to":"after"}]}`)
	f := publishDurableFlow(t, st, "preview", definition)
	for _, execute := range []bool{false, true} {
		request, _ := json.Marshal(map[string]any{"definition": definition, "input": map[string]any{"execute": execute, "value": "mapped"}, "dryRun": true})
		response, body := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/preview", string(request), auth("author", "r1", nil))
		if response.StatusCode != 200 {
			t.Fatalf("preview: %d %s", response.StatusCode, body)
		}
		var result engine.Preview
		if err := json.Unmarshal([]byte(body), &result); err != nil {
			t.Fatal(err)
		}
		if !result.Valid || result.Mode != "dry_run" || result.EffectsDispatched {
			t.Fatalf("preview mislabeled: %+v", result)
		}
		reports := map[string]engine.PreviewNode{}
		for _, n := range result.Nodes {
			reports[n.NodeID] = n
		}
		if execute {
			if reports["pure"].Status != "evaluated" || reports["effect"].Status != "skipped" {
				t.Fatalf("pure branch: %+v", reports)
			}
		} else {
			if reports["effect"].Status != "blocked" || reports["after"].Status != "blocked" {
				t.Fatalf("effect dispatched in dry run: %+v", reports)
			}
		}
	}
	var runs int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM flow_runs`).Scan(&runs); err != nil || runs != 0 || calls.Load() != 0 {
		t.Fatalf("preview created effect: runs=%d calls=%d err=%v", runs, calls.Load(), err)
	}
	response, _ := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/preview", `{}`, auth("viewer", "r1", nil))
	if response.StatusCode != 403 {
		t.Fatal("viewer previewed private definition")
	}
}

func TestParallelFailureDoesNotStrandHumanDecision(t *testing.T) {
	ts, pool, seed := newTestServer(t)
	seed("p", map[string]string{"author": "owner", "reviewer": "editor"})
	st := store.New(pool)
	ctx := context.Background()
	definition := json.RawMessage(`{"parallelism":2,"nodes":[{"id":"read","operator":"echo","retry":{"maxAttempts":2}},{"id":"review","operator":"human.approval","config":{"title":"Independent review","approverUsers":["reviewer"]}},{"id":"join","operator":"join"}],"edges":[{"from":"read","to":"join"},{"from":"review","to":"join"}]}`)
	f := publishDurableFlow(t, st, "parallel-recovery", definition)
	run, started, err := st.StartManualRun(ctx, "r1", "author", f.ID, "key", 1, json.RawMessage(`{}`))
	if err != nil || !started {
		t.Fatal(err)
	}
	e := engine.New()
	e.Register("echo", func(context.Context, any) (any, error) { return nil, fmt.Errorf("transient safe failure") })
	var def domain.Definition
	_ = json.Unmarshal(definition, &def)
	failed, err := e.RunDurable(ctx, st, run, &def, map[string]any{})
	if err != nil || failed.Status != "failed" {
		t.Fatalf("parallel run: %+v %v", failed, err)
	}
	path := fmt.Sprintf("/v1/flows/%s/runs/%d", f.ID, run.ID)
	response, body := do(t, "POST", ts.URL+path+"/nodes/review/decision", `{"attempt":1,"decision":"approve"}`, auth("reviewer", "r1", nil))
	if response.StatusCode != 200 {
		t.Fatalf("parallel pending decision stranded: %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", ts.URL+path+"/retry", `{"nodeId":"read","attempt":1}`, auth("author", "r1", nil))
	if response.StatusCode != 200 {
		t.Fatalf("parallel safe retry: %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", ts.URL+path+"/resume", `{}`, auth("author", "r1", nil))
	if response.StatusCode != 200 {
		t.Fatalf("parallel recovery: %d %s", response.StatusCode, body)
	}
}
