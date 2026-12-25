package server_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lumo-harness/platform/llm-gateway/internal/domain"
	"github.com/lumo-harness/platform/llm-gateway/internal/server"
	"github.com/lumo-harness/platform/llm-gateway/internal/store"
)

func TestDeploymentFallbackBeforeOutputAndTenantPolicy(t *testing.T) {
	var first, second atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { first.Add(1); w.WriteHeader(503) }))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		second.Add(1)
		w.Header().Set("X-Request-ID", "provider-req")
		fmt.Fprint(w, `{"model":"actual-b","usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}`)
	}))
	defer fallback.Close()
	ts, pool := setup(t, primary.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	st := store.New(pool)
	for i, d := range []store.Deployment{
		{ID: "a", LogicalModel: "test-model", ActualModel: "actual-a", UpstreamBaseURL: primary.URL, PriceInPerMtok: 3, PriceOutPerMtok: 15, TenantAllowlist: []string{"r1"}, Capabilities: []string{"chat", "stream"}, Enabled: true, Healthy: true},
		{ID: "b", LogicalModel: "test-model", ActualModel: "actual-b", UpstreamBaseURL: fallback.URL, PriceInPerMtok: 7, PriceOutPerMtok: 20, TenantAllowlist: []string{"r1"}, Capabilities: []string{"chat", "stream"}, Enabled: true, Healthy: true, ApprovedFallback: true, Priority: 1},
	} {
		if err := st.PutDeployment(context.Background(), d, nil); err != nil {
			t.Fatalf("deployment %d: %v", i, err)
		}
	}
	if _, err := pool.Exec(context.Background(), `UPDATE llm_deployments SET api_key='do-not-expose' WHERE id='a'`); err != nil {
		t.Fatal(err)
	}
	listReq, _ := http.NewRequest("GET", ts.URL+"/v1/deployments", nil)
	listReq.Header.Set("X-Lumo-User", "admin")
	listReq.Header.Set("X-Lumo-Role", "admin")
	listResp, listBody := call0(listReq)
	if listResp.StatusCode != 200 || strings.Contains(listBody, "do-not-expose") || !strings.Contains(listBody, `"apiKeySet":true`) {
		t.Fatalf("unsafe deployment read: %d %s", listResp.StatusCode, listBody)
	}
	resp, body := call(t, ts, false, nil)
	if resp.StatusCode != 200 || !strings.Contains(body, "actual-b") {
		t.Fatalf("fallback: %d %s", resp.StatusCode, body)
	}
	if first.Load() != 1 || second.Load() != 1 {
		t.Fatal("both attempts expected")
	}
	rows, err := st.AllDeployments(context.Background())
	if err != nil || len(rows) != 2 || rows[0].OutcomeFailures != 1 || rows[1].OutcomeSuccesses != 1 {
		t.Fatalf("deployment outcome counters: %+v %v", rows, err)
	}
	var pending, settled int
	pool.QueryRow(context.Background(), `SELECT count(*) FROM llm_meter_intents WHERE phase='pending'`).Scan(&pending)
	pool.QueryRow(context.Background(), `SELECT count(*) FROM llm_meter_intents WHERE phase='settled' AND deployment_id='b' AND upstream_request_id='provider-req'`).Scan(&settled)
	if pending != 1 || settled != 1 {
		t.Fatalf("each attempt liability: pending=%d settled=%d", pending, settled)
	}
	resp, _ = call(t, ts, false, map[string]string{"X-Lumo-Realm": "foreign"})
	if resp.StatusCode != 404 {
		t.Fatalf("foreign tenant: %d", resp.StatusCode)
	}
	if second.Load() != 1 {
		t.Fatal("tenant bypass")
	}
	if _, err := pool.Exec(context.Background(), `UPDATE llm_deployments SET approved_fallback=false WHERE id='b'`); err != nil {
		t.Fatal(err)
	}
	resp, _ = call(t, ts, false, nil)
	if resp.StatusCode != 502 || second.Load() != 1 {
		t.Fatal("unapproved fallback dispatched")
	}
}
func TestNeverFallbackAfterStreamOutput(t *testing.T) {
	var second atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"model\":\"a\",\"choices\":[{\"delta\":{\"content\":\"started\"}}]}\n\n")
	}))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { second.Add(1) }))
	defer fallback.Close()
	ts, pool := setup(t, primary.URL)
	seedBudgets(t, pool, 10000, 10000, 10000, 10000)
	st := store.New(pool)
	for i, url := range []string{primary.URL, fallback.URL} {
		if err := st.PutDeployment(context.Background(), store.Deployment{ID: fmt.Sprint(i), LogicalModel: "test-model", ActualModel: fmt.Sprint(i), UpstreamBaseURL: url, TenantAllowlist: []string{"r1"}, Capabilities: []string{"chat", "stream"}, Enabled: true, Healthy: true, ApprovedFallback: true, Priority: i}, nil); err != nil {
			t.Fatal(err)
		}
	}
	resp, body := call(t, ts, true, nil)
	if resp.StatusCode != 200 || !strings.Contains(body, "started") || second.Load() != 0 {
		t.Fatalf("spliced stream: %d %s", resp.StatusCode, body)
	}
	if len(readOutbox(t, pool)) != 0 {
		t.Fatal("interrupted stream must stay pending")
	}
}
func TestStrictReservationConcurrencyAndReconciliation(t *testing.T) {
	up := newFakeUpstream(t, true)
	_, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 10000, 10000, 10000, 10000)
	st := store.New(pool)
	if _, err := pool.Exec(context.Background(), `INSERT INTO budget_scope_caps VALUES('governed-run','run',10,0)`); err != nil {
		t.Fatal(err)
	}
	input := store.IntentInput{Context: domain.Attribution{UserID: "u1", ProjectID: "p1", SessionRef: "run"}, TraceID: "trace", LogicalModel: "logical", ActualModel: "native", DeploymentID: "dep", RateIn: 100, RateOut: 100, MaxTokens: 1000, Strict: true}
	accepted := make(chan string, 10)
	errs := make(chan error, 10)
	for range 10 {
		go func() {
			result, id, err := st.BeginIntent(context.Background(), input)
			if result.Approved {
				accepted <- id
			}
			errs <- err
		}()
	}
	for range 10 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	if len(accepted) != 1 {
		t.Fatalf("accepted %d", len(accepted))
	}
	id := <-accepted
	if err := st.ReleaseIntent(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	result, id, err := st.BeginIntent(context.Background(), input)
	if err != nil || !result.Approved {
		t.Fatal("release failed", err)
	}
	st.DispatchIntent(context.Background(), id)
	st.ReleaseIntent(context.Background(), id)
	result, _, err = st.BeginIntent(context.Background(), input)
	if err != nil || result.Approved {
		t.Fatal("dispatched release must retain liability", err)
	}
	obs := store.Observation{State: "known", InputTokens: 500, OutputTokens: 100, UpstreamRequestID: "receipt"}
	changed, err := st.SettleIntent(context.Background(), id, &obs, "admin", "provider invoice")
	if err != nil || !changed {
		t.Fatal("settle", err)
	}
	changed, err = st.SettleIntent(context.Background(), id, &obs, "admin", "provider invoice")
	if err != nil || changed {
		t.Fatal("duplicate settlement", err)
	}
	if len(readOutbox(t, pool)) != 1 || treeBudget(t, pool, "user", "u1") != 9400 {
		t.Fatal("incorrect settlement")
	}
}

func TestAccountingFailureRetainsRecoverableObservation(t *testing.T) {
	up := newFakeUpstream(t, true)
	ts, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 1000, 1000, 1000, 1000)
	_, err := pool.Exec(context.Background(), `CREATE FUNCTION reject_accounting() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'temporary accounting unavailable'; END $$;CREATE TRIGGER reject_accounting BEFORE INSERT ON usage_event_outbox FOR EACH ROW EXECUTE FUNCTION reject_accounting()`)
	if err != nil {
		t.Fatal(err)
	}
	resp, _ := call(t, ts, false, nil)
	if resp.StatusCode != 200 {
		t.Fatal("provider response lost")
	}
	var pending int
	pool.QueryRow(context.Background(), `SELECT count(*) FROM llm_meter_intents WHERE phase='pending' AND usage_state='known'`).Scan(&pending)
	if pending != 1 || treeBudget(t, pool, "user", "u1") != 1000 {
		t.Fatal("failed accounting lost atomicity")
	}
	if _, err = pool.Exec(context.Background(), `DROP TRIGGER reject_accounting ON usage_event_outbox`); err != nil {
		t.Fatal(err)
	}
	st := store.New(pool)
	for range 2 {
		if err = st.RetrySettlements(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(readOutbox(t, pool)) != 1 || treeBudget(t, pool, "user", "u1") != 958 {
		t.Fatal("recovery not exactly once")
	}
}

func TestReconciliationHTTPRequiresAdminAndEvidence(t *testing.T) {
	up := newFakeUpstream(t, false)
	ts, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 1000, 1000, 1000, 1000)
	call(t, ts, false, nil)
	var id string
	if err := pool.QueryRow(context.Background(), `SELECT id FROM llm_meter_intents`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	pendingReq, _ := http.NewRequest("GET", ts.URL+"/v1/metering/pending", nil)
	pendingReq.Header.Set("X-Lumo-User", "operator")
	pendingReq.Header.Set("X-Lumo-Role", "admin")
	pendingResp, pendingBody := call0(pendingReq)
	if pendingResp.StatusCode != 200 || !strings.Contains(pendingBody, id) || !strings.Contains(pendingBody, `"reservedTokens"`) || !strings.Contains(pendingBody, `"createdAt"`) {
		t.Fatalf("pending projection: %d %s", pendingResp.StatusCode, pendingBody)
	}

	reconcile := func(role, body string) int {
		req, _ := http.NewRequest("POST", ts.URL+"/v1/metering/"+id+"/reconcile", strings.NewReader(body))
		req.Header.Set("X-Lumo-Role", role)
		req.Header.Set("X-Lumo-User", "operator")
		resp, _ := call0(req)
		return resp.StatusCode
	}
	body := `{"usage":{"state":"known","inputTokens":10,"outputTokens":2,"upstreamRequestId":"invoice-req"},"evidence":"provider invoice"}`
	if code := reconcile("viewer", body); code != 403 {
		t.Fatalf("non-admin allowed: %d", code)
	}
	if code := reconcile("admin", `{"usage":{"state":"known"},"evidence":"invoice"}`); code != 400 {
		t.Fatalf("missing counters accepted: %d", code)
	}
	for range 2 {
		if code := reconcile("admin", body); code != 200 {
			t.Fatalf("valid reconciliation: %d", code)
		}
	}
	if len(readOutbox(t, pool)) != 1 || treeBudget(t, pool, "user", "u1") != 988 {
		t.Fatal("HTTP reconciliation double charged")
	}
}

func TestEmptyUsageIsNotKnownZero(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"model":"test-model","usage":{}}`) }))
	defer up.Close()
	ts, pool := setup(t, up.URL)
	seedBudgets(t, pool, 1000, 1000, 1000, 1000)
	call(t, ts, false, nil)
	if len(readOutbox(t, pool)) != 0 {
		t.Fatal("empty usage became zero event")
	}
}

func TestStrictPolicyIsConnectedToHTTPDispatch(t *testing.T) {
	up := newFakeUpstream(t, true)
	ts, pool := setup(t, up.ts.URL, server.WithStrictReservation(8192))
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	resp, _ := call(t, ts, false, nil)
	if resp.StatusCode != 400 {
		t.Fatalf("unbounded strict request: %d", resp.StatusCode)
	}
	if _, err := pool.Exec(context.Background(), `INSERT INTO budget_scope_caps VALUES('governed-run','strict-run',1,0)`); err != nil {
		t.Fatal(err)
	}
	invoke := func() int {
		req, _ := http.NewRequest("POST", ts.URL+"/v1/chat/completions", strings.NewReader(`{"model":"test-model","messages":[],"max_tokens":16}`))
		for key, value := range map[string]string{"X-Lumo-Realm": "r1", "X-Lumo-User": "u1", "X-Lumo-Dept": "d", "X-Lumo-Role": "viewer", "X-Lumo-Project": "p1", "X-Lumo-Session": "strict-run"} {
			req.Header.Set(key, value)
		}
		resp, _ := call0(req)
		return resp.StatusCode
	}
	if status := invoke(); status != 402 {
		t.Fatalf("insufficient strict money cap: %d", status)
	}
	if _, err := pool.Exec(context.Background(), `UPDATE budget_scope_caps SET cap_cents=100 WHERE id='strict-run'`); err != nil {
		t.Fatal(err)
	}
	if status := invoke(); status != 200 {
		t.Fatalf("bounded strict request: %d", status)
	}
	var count int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM llm_meter_intents WHERE strict AND reserved_tokens=8192 AND phase='settled'`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("missing actual strict intent: %d %v", count, err)
	}
}

func TestReviewReclaimsAbandonedPreparedIntentAfterRestart(t *testing.T) {
	up := newFakeUpstream(t, true)
	_, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `INSERT INTO budget_scope_caps VALUES('governed-run','crashed-run',1,0)`); err != nil {
		t.Fatal(err)
	}
	in := store.IntentInput{Context: domain.Attribution{UserID: "u1", ProjectID: "p1", SessionRef: "crashed-run"}, LogicalModel: "test-model", ActualModel: "test-model", RateIn: 100, RateOut: 100, Strict: true, MaxTokens: 100}
	first, id, err := store.New(pool).BeginIntent(ctx, in)
	if err != nil || !first.Approved {
		t.Fatalf("initial reservation: %+v %v", first, err)
	}
	if _, err = pool.Exec(ctx, `UPDATE llm_meter_intents SET created_at=now()-interval '1 day',updated_at=now()-interval '1 day' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	restarted := store.New(pool)
	if err = restarted.Init(ctx); err != nil {
		t.Fatal(err)
	}
	if err = restarted.RetrySettlements(ctx); err != nil {
		t.Fatal(err)
	}
	second, _, err := restarted.BeginIntent(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if !second.Approved {
		t.Fatalf("never-dispatched pre-crash reservation permanently consumes cap after restart: %+v", second)
	}
}

func TestReviewStructuredOutputRequiresDeclaredCapability(t *testing.T) {
	var called atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called.Add(1)
		fmt.Fprint(w, `{"model":"chat-only","usage":{"prompt_tokens":1,"completion_tokens":1}}`)
	}))
	defer up.Close()
	ts, pool := setup(t, up.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	if err := store.New(pool).PutDeployment(context.Background(), store.Deployment{ID: "chat-only", LogicalModel: "test-model", ActualModel: "chat-only", UpstreamBaseURL: up.URL, TenantAllowlist: []string{"r1"}, Capabilities: []string{"chat"}, Enabled: true, Healthy: true}, nil); err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest("POST", ts.URL+"/v1/chat/completions", strings.NewReader(`{"model":"test-model","messages":[],"response_format":{"type":"json_schema","json_schema":{"name":"object","schema":{"type":"object"}}}}`))
	for k, v := range map[string]string{"X-Lumo-Realm": "r1", "X-Lumo-User": "u1", "X-Lumo-Dept": "d", "X-Lumo-Role": "viewer", "X-Lumo-Project": "p1"} {
		req.Header.Set(k, v)
	}
	resp, body := call0(req)
	if called.Load() != 0 {
		t.Fatalf("structured request dispatched to chat-only deployment: status=%d body=%s", resp.StatusCode, body)
	}
}

func TestSelectableRoutingPolicyUsesOnlyApprovedEligibleDeployments(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"usage":{"prompt_tokens":1,"completion_tokens":1}}`)
	}))
	defer up.Close()
	ts, pool := setup(t, up.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	st := store.New(pool)
	ctx := context.Background()
	for i, id := range []string{"primary", "approved", "unapproved", "foreign", "incapable"} {
		d := store.Deployment{ID: id, LogicalModel: "test-model", ActualModel: id, UpstreamBaseURL: up.URL, PriceInPerMtok: 30 - float64(i)*7, PriceOutPerMtok: 30 - float64(i)*7, TenantAllowlist: []string{"r1"}, Capabilities: []string{"chat"}, Enabled: true, Healthy: true, ApprovedFallback: id != "unapproved", Priority: i, RoutingPolicy: "price"}
		if id == "foreign" {
			d.TenantAllowlist = []string{"other"}
		}
		if id == "incapable" {
			d.Capabilities = []string{"tools"}
		}
		if err := st.PutDeployment(ctx, d, nil); err != nil {
			t.Fatal(err)
		}
	}
	resp, body := call(t, ts, false, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("price request %d %s", resp.StatusCode, body)
	}
	var picked string
	if err := pool.QueryRow(ctx, `SELECT deployment_id FROM llm_meter_intents ORDER BY created_at DESC LIMIT 1`).Scan(&picked); err != nil || picked != "approved" {
		t.Fatalf("price policy=%s %v", picked, err)
	}
	for id, duration := range map[string]time.Duration{"primary": 5 * time.Millisecond, "approved": 100 * time.Millisecond, "unapproved": time.Millisecond} {
		d := store.Deployment{ID: id, LogicalModel: "test-model", ActualModel: id, UpstreamBaseURL: up.URL}
		if err := st.DeploymentOutcome(ctx, d, store.DeploymentResult{Complete: true, Duration: duration}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `UPDATE llm_providers SET routing_policy='latency' WHERE model='test-model'`); err != nil {
		t.Fatal(err)
	}
	resp, body = call(t, ts, false, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("latency request %d %s", resp.StatusCode, body)
	}
	if err := pool.QueryRow(ctx, `SELECT deployment_id FROM llm_meter_intents ORDER BY created_at DESC LIMIT 1`).Scan(&picked); err != nil || picked != "primary" {
		t.Fatalf("latency policy=%s %v", picked, err)
	}
	rows, err := st.AllDeployments(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if rows[0].RoutingPolicy != "latency" || rows[0].LatencyMs == nil {
		t.Fatalf("observable policy/measurement missing: %+v", rows[0])
	}
}

func TestExpiredPreparationCannotDispatchButUnknownDispatchedLiabilitySurvives(t *testing.T) {
	up := newFakeUpstream(t, true)
	_, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	st, ctx := store.New(pool), context.Background()
	if _, err := pool.Exec(ctx, `INSERT INTO budget_scope_caps VALUES('governed-run','lease',1,0)`); err != nil {
		t.Fatal(err)
	}
	in := store.IntentInput{Context: domain.Attribution{UserID: "u1", ProjectID: "p1", SessionRef: "lease"}, RateIn: 100, RateOut: 100, Strict: true, MaxTokens: 100}
	_, id, err := st.BeginIntent(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE llm_meter_intents SET prepared_expires_at=now()-interval '1 second' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if err = st.DispatchIntent(ctx, id); err == nil {
		t.Fatal("expired intent dispatched")
	}
	next, id, err := st.BeginIntent(ctx, in)
	if err != nil || !next.Approved {
		t.Fatalf("expired not reclaimed: %+v %v", next, err)
	}
	if err = st.DispatchIntent(ctx, id); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE llm_meter_intents SET created_at=now()-interval '1 day',prepared_expires_at=now()-interval '1 day' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if err = st.RetrySettlements(ctx); err != nil {
		t.Fatal(err)
	}
	next, _, err = st.BeginIntent(ctx, in)
	if err != nil || next.Approved {
		t.Fatalf("dispatched liability lost: %+v %v", next, err)
	}
}

func TestDelegatedChildUsesTrustedSharedMonetaryPool(t *testing.T) {
	up := newFakeUpstream(t, true)
	_, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	st, ctx := store.New(pool), context.Background()
	if _, err := pool.Exec(ctx, `INSERT INTO budget_scope_caps VALUES('governed-run','parent',1,0);
 INSERT INTO llm_meter_delegations(id,realm,parent_session,child_session,attribution,adopted_at) VALUES('grant','r1','parent','child','{"context":{"userId":"u1","projectId":"p1"},"budgetScopeRef":"parent"}',now())`); err != nil {
		t.Fatal(err)
	}
	in := store.IntentInput{Context: domain.Attribution{UserID: "u1", ProjectID: "p1", SessionRef: "parent"}, Realm: "r1", RateIn: 100, RateOut: 100, Strict: true, MaxTokens: 100}
	_, parent, err := st.BeginIntent(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	in.Context.SessionRef = "child"
	next, _, err := st.BeginIntent(ctx, in)
	if err != nil || next.Approved {
		t.Fatalf("child escaped parent reservation: %+v %v", next, err)
	}
	if err = st.ReleaseIntent(ctx, parent); err != nil {
		t.Fatal(err)
	}
	next, child, err := st.BeginIntent(ctx, in)
	if err != nil || !next.Approved {
		t.Fatalf("child should fit: %+v %v", next, err)
	}
	if err = st.DispatchIntent(ctx, child); err != nil {
		t.Fatal(err)
	}
	if err = st.ObserveIntent(ctx, child, store.Observation{State: "known", InputTokens: 100}); err != nil {
		t.Fatal(err)
	}
	in.Context.SessionRef = "parent"
	next, _, err = st.BeginIntent(ctx, in)
	if err != nil || next.Approved {
		t.Fatalf("child spend missing from parent pool: %+v %v", next, err)
	}
	in.Context.SessionRef = "child"
	in.Context.UserID = "u2"
	if _, _, err = st.BeginIntent(ctx, in); err == nil {
		t.Fatal("delegated owner mismatch accepted")
	}
}

func TestUnpricedKnownTokensDebitOnceBeforeMonetaryReconciliation(t *testing.T) {
	up := newFakeUpstream(t, true)
	_, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 10, 10, 10, 10)
	st, ctx := store.New(pool), context.Background()
	in := store.IntentInput{Context: domain.Attribution{UserID: "u1", ProjectID: "p1", SessionRef: "unpriced"}}
	first, id, err := st.BeginIntent(ctx, in)
	if err != nil || !first.Approved {
		t.Fatalf("initial %+v %v", first, err)
	}
	if err = st.DispatchIntent(ctx, id); err != nil {
		t.Fatal(err)
	}
	// Native and compatibility writers can create unpriced intents in this shared table.
	if _, err = pool.Exec(ctx, `UPDATE llm_meter_intents SET rate_in=NULL,rate_out=NULL WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if err = st.ObserveIntent(ctx, id, store.Observation{State: "known", InputTokens: 20, OutputTokens: 3}); err != nil {
		t.Fatal(err)
	}
	second, _, err := st.BeginIntent(ctx, in)
	if err != nil || second.Approved {
		t.Fatalf("known tokens escaped budget %+v %v", second, err)
	}
	assertBalances := func() {
		t.Helper()
		for _, kind := range []string{"user", "project"} {
			owner := "u1"
			if kind == "project" {
				owner = "p1"
			}
			var balance int64
			if err := pool.QueryRow(ctx, `SELECT budget FROM budget_trees WHERE kind=$1 AND id=$2`, kind, owner).Scan(&balance); err != nil || balance != -13 {
				t.Fatalf("balance %s=%d %v", kind, balance, err)
			}
		}
	}
	assertBalances()
	if len(readOutbox(t, pool)) != 0 {
		t.Fatal("missing price fabricated cost event")
	}
	if err = st.RetrySettlements(ctx); err != nil {
		t.Fatal(err)
	}
	assertBalances()
	rateIn, rateOut := 100.0, 200.0
	usage := store.Observation{State: "known", InputTokens: 20, OutputTokens: 3, RateIn: &rateIn, RateOut: &rateOut}
	changed, err := st.SettleIntent(ctx, id, &usage, "admin", "invoice")
	if err != nil || !changed {
		t.Fatalf("reconcile %v %v", changed, err)
	}
	changed, err = st.SettleIntent(ctx, id, &usage, "admin", "invoice")
	if err != nil || changed {
		t.Fatalf("reconcile replay %v %v", changed, err)
	}
	assertBalances()
	if len(readOutbox(t, pool)) != 1 {
		t.Fatal("expected exactly one priced event")
	}
}

func TestDeploymentResultsSeparateCompletionFromHealthAndIgnoreOldRoutes(t *testing.T) {
	ctx := context.Background()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
	}))
	defer upstream.Close()
	ts, pool := setup(t, upstream.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	st := store.New(pool)
	d := store.Deployment{ID: "obs", LogicalModel: "test-model", ActualModel: "v1", UpstreamBaseURL: upstream.URL, TenantAllowlist: []string{"r1"}, Capabilities: []string{"chat", "stream"}, Enabled: true, Healthy: true, PriceInPerMtok: 3, PriceOutPerMtok: 15}
	write := func(value store.Deployment) {
		t.Helper()
		if err := st.PutDeployment(ctx, value, nil); err != nil {
			t.Fatal(err)
		}
	}
	read := func() store.Deployment {
		t.Helper()
		rows, err := st.AllDeployments(ctx)
		if err != nil || len(rows) != 1 {
			t.Fatalf("unexpected deployment rows: %d %v", len(rows), err)
		}
		return rows[0]
	}
	write(d)
	resp, _ := call(t, ts, false, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatal(resp.StatusCode)
	}
	if got := read(); got.OutcomeSuccesses != 0 || got.OutcomeFailures != 1 || got.Failures != 0 || got.CircuitUntil != nil || got.LatencyMs != nil {
		t.Fatalf("rejection counted as success or circuit trip: %+v", got)
	}
	success := store.DeploymentResult{Complete: true, Duration: 100 * time.Millisecond}
	if err := st.DeploymentOutcome(ctx, d, success); err != nil {
		t.Fatal(err)
	}
	d.Priority = 2
	write(d)
	if got := read(); got.OutcomeSuccesses != 1 || got.OutcomeFailures != 1 || got.LatencyMs == nil || *got.LatencyMs != 100 {
		t.Fatalf("priority edit lost observations: %+v", got)
	}
	next := d
	next.ActualModel = "v2"
	write(next)
	if err := st.DeploymentOutcome(ctx, d, success); err != nil {
		t.Fatal(err)
	}
	if got := read(); got.OutcomeSuccesses != 0 || got.OutcomeFailures != 0 || got.LatencyMs != nil {
		t.Fatalf("old route leaked into new model: %+v", got)
	}
}
