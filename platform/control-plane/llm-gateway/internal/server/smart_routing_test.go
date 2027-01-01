package server_test

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/llm-gateway/internal/gateway"
	"github.com/lumo-harness/platform/llm-gateway/internal/server"
	"github.com/lumo-harness/platform/llm-gateway/internal/store"
)

func testRoute(id, url string, priority int) store.Deployment {
	return store.Deployment{
		ID: id, LogicalModel: "test-model", ActualModel: id, UpstreamBaseURL: url,
		PriceInPerMtok: 1, PriceOutPerMtok: 1, Enabled: true, Healthy: true,
		TenantAllowlist: []string{"r1"}, Capabilities: []string{"chat", "stream"},
		Priority: priority, ApprovedFallback: priority != 0,
	}
}

func routedRequest(t *testing.T, ts *httptest.Server, content string, maxTokens int) int {
	t.Helper()
	body := fmt.Sprintf(`{"model":"test-model","messages":[{"role":"user","content":%q}],"max_tokens":%d}`, content, maxTokens)
	req, err := http.NewRequest("POST", ts.URL+"/v1/chat/completions", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	for key, value := range map[string]string{"Realm": "r1", "User": "u1", "Dept": "d", "Role": "viewer", "Project": "p1", "Session": "test-run"} {
		req.Header.Set("X-Lumo-"+key, value)
	}
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func TestRoutePolicyUpgradeAndEligibility(t *testing.T) {
	up := newFakeUpstream(t, true)
	_, pool := setup(t, up.ts.URL)
	ctx, st := context.Background(), store.New(pool)
	_, err := pool.Exec(ctx, `
 ALTER TABLE llm_providers DROP CONSTRAINT llm_providers_routing_policy_v2,
 ADD CHECK(routing_policy IN ('priority','price','latency'));
 UPDATE llm_providers SET routing_policy='latency';`)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := st.Init(ctx); err != nil {
			t.Fatal(err)
		}
	}
	valid := testRoute("primary", up.ts.URL, 0)
	if err := st.PutDeployment(ctx, valid, nil); err != nil {
		t.Fatal(err)
	}
	rows, err := st.AllDeployments(ctx)
	if err != nil || len(rows) != 1 || rows[0].RoutingPolicy != "latency" || !rows[0].ProviderEnabled {
		t.Fatal("upgrade lost a configured policy or status", err)
	}
	if _, err := pool.Exec(ctx, "UPDATE llm_providers SET routing_policy='unsupported'"); err == nil {
		t.Fatal("upgrade dropped database validation")
	}
	for i, id := range []string{"approved", "unauthorized", "foreign", "incapable", "offline", "disabled", "circuit"} {
		d := testRoute(id, up.ts.URL, i+1)
		switch id {
		case "unauthorized":
			d.ApprovedFallback = false
		case "foreign":
			d.TenantAllowlist = []string{"r2"}
		case "incapable":
			d.Capabilities = []string{"chat"}
		case "offline":
			d.Healthy = false
		case "disabled":
			d.Enabled = false
		}
		if err := st.PutDeployment(ctx, d, nil); err != nil {
			t.Fatal(err)
		}
	}
	_, err = pool.Exec(ctx, `
 UPDATE llm_deployments SET outcome_successes=1000, latency_ms=1;
 UPDATE llm_deployments SET circuit_until=now()+interval '1 hour' WHERE id='circuit';
 UPDATE llm_deployments SET outcome_successes=95, outcome_failures=5, latency_ms=10000 WHERE id='primary';
 UPDATE llm_deployments SET outcome_successes=90, outcome_failures=10, latency_ms=200 WHERE id='approved';`)
	if err != nil {
		t.Fatal(err)
	}
	for policy, want := range map[string]string{"quality": "primary", "balanced": "approved"} {
		valid.RoutingPolicy = policy
		if err := st.PutDeployment(ctx, valid, nil); err != nil {
			t.Fatal(err)
		}
		ds, err := st.Deployments(ctx, valid.LogicalModel, "r1", []string{"chat", "stream"})
		if err != nil || len(ds) != 2 || ds[0].ID != want {
			t.Fatalf("%s routing returned wrong eligible candidates: %d %v", policy, len(ds), err)
		}
	}
	if _, err := pool.Exec(ctx, "UPDATE llm_providers SET enabled=false"); err != nil {
		t.Fatal(err)
	}
	rows, err = st.AllDeployments(ctx)
	if err != nil || len(rows) != 8 || rows[0].ProviderEnabled {
		t.Fatal("disabled provider was not visible to admin", err)
	}
	if _, err := st.Deployments(ctx, valid.LogicalModel, "r1", []string{"chat"}); !errors.Is(err, store.ErrUnknownModel) {
		t.Fatal("disabled provider remained eligible")
	}
}

func TestRequestWeightsAffectRoutingOnly(t *testing.T) {
	up := newFakeUpstream(t, true)
	ts, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 10000, 10000, 10000, 10000)
	ctx, st := context.Background(), store.New(pool)
	in, out := testRoute("input", up.ts.URL, 0), testRoute("output", up.ts.URL, 1)
	in.PriceOutPerMtok, out.PriceInPerMtok = 10, 11
	in.RoutingPolicy = "price"
	for _, d := range []store.Deployment{in, out} {
		if err := st.PutDeployment(ctx, d, nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, tt := range []struct {
		content string
		limit   int
		want    string
	}{
		{"short prompt", 2048, "output"}, {strings.Repeat("x", 4000), 16, "input"},
	} {
		if got := routedRequest(t, ts, tt.content, tt.limit); got != 200 {
			t.Fatal("weighted routing failed", got)
		}
		var picked string
		if err := pool.QueryRow(ctx, "SELECT deployment_id FROM llm_meter_intents ORDER BY created_at DESC LIMIT 1").Scan(&picked); err != nil || picked != tt.want {
			t.Fatal("wrong weighted route", picked, err)
		}
	}
	events := readOutbox(t, pool)
	if len(events) != 2 || math.Abs(events[0].CostUSD-342.0/1e6) > 1e-10 || math.Abs(events[1].CostUSD-150.0/1e6) > 1e-10 ||
		treeBudget(t, pool, "user", "u1") != 9916 {
		t.Fatal("billing must use observed 30 input + 12 output tokens and actual route rate")
	}
}

func TestCooldownFallbackDoesNotInventUsageOrFailures(t *testing.T) {
	ctx := context.Background()
	var calls atomic.Int32
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "120")
		w.WriteHeader(429)
	}))
	defer first.Close()
	second := newFakeUpstream(t, true)
	_, pool := setup(t, first.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	st := store.New(pool)
	for _, d := range []store.Deployment{testRoute("a", first.URL, 0), testRoute("b", second.ts.URL, 1)} {
		if err := st.PutDeployment(ctx, d, nil); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		shared, err := gateway.NewPgProviderUsage(ctx, pool)
		if err != nil {
			t.Fatal(err)
		}
		gw := gateway.New(http.DefaultClient, nil)
		gw.SetProviderUsageStore(shared)
		mux := http.NewServeMux()
		server.New(st, gw, nil).Register(mux)
		ts := httptest.NewServer(mux)
		resp, _ := call(t, ts, false, nil)
		ts.Close()
		shared.Close()
		if resp.StatusCode != 200 {
			t.Fatal("approved fallback unavailable", resp.StatusCode)
		}
	}
	var pending, released, settled int
	if err := pool.QueryRow(ctx, `SELECT count(*) FILTER (WHERE phase='pending'), count(*) FILTER (WHERE phase='released'), count(*) FILTER (WHERE phase='settled') FROM llm_meter_intents`).Scan(&pending, &released, &settled); err != nil {
		t.Fatal(err)
	}
	if pending != 1 || released != 1 || settled != 2 || calls.Load() != 1 || len(readOutbox(t, pool)) != 2 {
		t.Fatalf("pending=%d released=%d settled=%d upstream calls=%d", pending, released, settled, calls.Load())
	}
	ds, err := st.AllDeployments(ctx)
	if err != nil || len(ds) != 2 || ds[0].OutcomeFailures != 1 || ds[0].Failures != 1 {
		t.Fatal("cooldown rejection counted as deployment failure", err)
	}
}

func TestStrictCapTriesOnlyAffordableApprovedRoutes(t *testing.T) {
	ctx := context.Background()
	var expensiveCalls atomic.Int32
	expensive := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		expensiveCalls.Add(1)
		w.WriteHeader(500)
	}))
	defer expensive.Close()
	cheap := newFakeUpstream(t, true)
	ts, pool := setup(t, expensive.URL, server.WithStrictReservation(8192))
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	if _, err := pool.Exec(ctx, `INSERT INTO budget_scope_caps VALUES('governed-run','test-run',1,0)`); err != nil {
		t.Fatal(err)
	}
	st := store.New(pool)
	first, second := testRoute("expensive", expensive.URL, 0), testRoute("cheap", cheap.ts.URL, 1)
	first.PriceInPerMtok = 100
	second.ApprovedFallback = false
	for _, d := range []store.Deployment{first, second} {
		if err := st.PutDeployment(ctx, d, nil); err != nil {
			t.Fatal(err)
		}
	}
	if got := routedRequest(t, ts, "hello", 16); got != 402 {
		t.Fatal("unapproved low-price route used", got)
	}
	second.ApprovedFallback = true
	if err := st.PutDeployment(ctx, second, nil); err != nil {
		t.Fatal(err)
	}
	if got := routedRequest(t, ts, "hello", 16); got != 200 {
		t.Fatal("eligible low-price route denied", got)
	}
	if _, err := pool.Exec(ctx, `UPDATE budget_scope_caps SET spent_cents=1`); err != nil {
		t.Fatal(err)
	}
	if got := routedRequest(t, ts, "hello", 16); got != 402 {
		t.Fatal("exhausted cap bypass", got)
	}
	events := readOutbox(t, pool)
	if len(events) != 1 || expensiveCalls.Load() != 0 || treeBudget(t, pool, "user", "u1") != 99958 {
		t.Fatal("unapproved, denied, or unaffordable request billed")
	}
}

func TestApprovalRevokedDuringFirstAttemptPreventsDispatch(t *testing.T) {
	ctx := context.Background()
	var fallbackCalls atomic.Int32
	second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fallbackCalls.Add(1)
		w.WriteHeader(200)
	}))
	defer second.Close()
	ts, pool := setup(t, second.URL)
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if _, err := pool.Exec(ctx, `UPDATE llm_deployments SET approved_fallback=false WHERE id='second'`); err != nil {
			t.Error(err)
		}
		w.WriteHeader(503)
	}))
	defer first.Close()
	for _, d := range []store.Deployment{testRoute("first", first.URL, 0), testRoute("second", second.URL, 1)} {
		if err := store.New(pool).PutDeployment(ctx, d, nil); err != nil {
			t.Fatal(err)
		}
	}
	if got := routedRequest(t, ts, "hello", 16); got != 409 || fallbackCalls.Load() != 0 {
		t.Fatal("dispatched after revocation", got, fallbackCalls.Load())
	}
}

func TestDeploymentTargetChangesDoNotInheritSecretsOrCircuit(t *testing.T) {
	ctx := context.Background()
	_, pool := setup(t, "https://old.invalid")
	st := store.New(pool)
	d := testRoute("first", "https://old.invalid", 0)
	key := "fixture-secret"
	if err := st.PutDeployment(ctx, d, &key); err != nil {
		t.Fatal(err)
	}
	d.UpstreamBaseURL += "/"
	if err := st.PutDeployment(ctx, d, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE llm_deployments SET failures=3, circuit_until=now()+interval '1 minute'`); err != nil {
		t.Fatal(err)
	}
	d.UpstreamBaseURL = "https://new.invalid"
	d.RoutingPolicy = "quality"
	if err := st.PutDeployment(ctx, d, nil); err == nil {
		t.Fatal("reused old credentials on new destination")
	}
	ds, err := st.AllDeployments(ctx)
	if err != nil || len(ds) != 1 || ds[0].UpstreamBaseURL != "https://old.invalid/" || !ds[0].APIKeySet || ds[0].RoutingPolicy != "priority" {
		t.Fatal("rejected write changed policy or credentials", err)
	}
	empty := ""
	if err := st.PutDeployment(ctx, d, &empty); err != nil {
		t.Fatal(err)
	}
	ds, err = st.AllDeployments(ctx)
	if err != nil || len(ds) != 1 || ds[0].APIKeySet || ds[0].CircuitUntil != nil || ds[0].Failures != 0 || ds[0].RoutingPolicy != "quality" {
		t.Fatal("target inherited prior credentials or circuit", err)
	}
	late := store.DeploymentResult{HealthFailure: true}
	if err := st.DeploymentOutcome(ctx, d, late); err != nil {
		t.Fatal(err)
	}
	if err := st.PutDeployment(ctx, d, &key); err != nil {
		t.Fatal(err)
	}
	if err := st.DeploymentOutcome(ctx, d, late); err != nil {
		t.Fatal(err)
	}
	ds, err = st.AllDeployments(ctx)
	if err != nil || len(ds) != 1 || !ds[0].APIKeySet || ds[0].Failures != 0 || ds[0].OutcomeFailures != 0 {
		t.Fatal("stale observations persisted after key rotation", err)
	}
}

func TestClientCancellationDoesNotTripDeploymentCircuit(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { cancel() }))
	defer up.Close()
	_, pool := setup(t, up.URL)
	seedBudgets(t, pool, 1000, 1000, 1000, 1000)
	st := store.New(pool)
	if err := st.PutDeployment(ctx, testRoute("a", up.URL, 0), nil); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	server.New(st, gateway.New(http.DefaultClient, nil), nil).Register(mux)
	req := httptest.NewRequestWithContext(ctx, "POST", "/v1/chat/completions", strings.NewReader(`{"model":"test-model","messages":[]}`))
	for key, value := range map[string]string{"Realm": "r1", "User": "u1", "Dept": "d", "Role": "viewer", "Project": "p1"} {
		req.Header.Set("X-Lumo-"+key, value)
	}
	mux.ServeHTTP(httptest.NewRecorder(), req)
	rows, err := st.AllDeployments(context.Background())
	if err != nil || len(rows) != 1 || rows[0].Failures != 0 || rows[0].OutcomeFailures != 0 {
		t.Fatal("client cancellation counted as provider failure", err)
	}
	intents, err := st.PendingIntents(context.Background())
	if err != nil || len(intents) != 1 || intents[0].Phase != "pending" {
		t.Fatal("cancelled request lost liability", err)
	}
}

func TestReconcileSingleMissingRatePreservesQuotedPrice(t *testing.T) {
	up := newFakeUpstream(t, false)
	ts, pool := setup(t, up.ts.URL)
	seedBudgets(t, pool, 1000, 1000, 1000, 1000)
	call(t, ts, false, nil)
	var id string
	if err := pool.QueryRow(context.Background(), `UPDATE llm_meter_intents SET rate_out=NULL RETURNING id`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	reconcile := func(evidence string) int {
		body := fmt.Sprintf(`{"usage":{"state":"known","inputTokens":10,"outputTokens":2,"rateOut":8},"evidence":%q}`, evidence)
		req, _ := http.NewRequest("POST", ts.URL+"/v1/metering/"+id+"/reconcile", strings.NewReader(body))
		req.Header.Set("X-Lumo-Role", "admin")
		req.Header.Set("X-Lumo-User", "operator")
		resp, _ := call0(req)
		return resp.StatusCode
	}
	if reconcile("  ") != 400 || reconcile("invoice") != 200 || reconcile("invoice") != 200 {
		t.Fatal("reconciliation rejected or blank evidence accepted")
	}
	ev := readOutbox(t, pool)
	if len(ev) != 1 || math.Abs(ev[0].CostUSD-46.0/1e6) > 1e-10 || treeBudget(t, pool, "user", "u1") != 988 {
		t.Fatal("single missing price failed to settle with preserved input rate")
	}
}
