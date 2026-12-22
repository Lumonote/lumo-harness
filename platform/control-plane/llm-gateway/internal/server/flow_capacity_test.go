package server_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/llm-gateway/internal/gateway"
	"github.com/lumo-harness/platform/llm-gateway/internal/server"
	"github.com/lumo-harness/platform/llm-gateway/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func TestFlowCapacityVerifiedEndToEnd(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Lumo-Flow-Signature") != "" || r.Header.Get("X-Lumo-Flow-Claim") != "" {
			t.Error("internal approval leaked")
		}
		if calls.Add(1) == 1 {
			w.Header().Set("Retry-After", "90")
			w.WriteHeader(429)
			return
		}
		fmt.Fprint(w, `{"model":"test-model","usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}`)
	}))
	defer upstream.Close()
	ordinary, pool := setup(t, upstream.URL)
	ctx := context.Background()
	seedBudgets(t, pool, 100000, 100000, 100000, 100000)
	shared, err := gateway.NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	defer shared.Close()
	gw := gateway.New(http.DefaultClient, nil)
	gw.SetProviderUsageStore(shared)
	initServer := func(mode string) (*httptest.Server, observability.CapacityPolicy) {
		policy, err := observability.NewCapacityPolicy(mode, strings.Repeat("x", 32), "token")
		if err != nil {
			t.Fatal(err)
		}
		mux := http.NewServeMux()
		server.New(store.New(pool), gw, nil, server.WithFlowCapacity(policy)).Register(mux)
		res := httptest.NewServer(observability.RequireControlPlaneToken("token")(mux))
		t.Cleanup(res.Close)
		return res, policy
	}
	automatic, auto := initServer("auto")
	observer, shadow := initServer("shadow")
	body := `{"model":"test-model","messages":[{"role":"user","content":"hi"}]}`
	identity := observability.Identity{Realm: "r1", UserID: "u1", DeptID: "d1", ProjectID: "p1", Roles: []string{"user"}}
	unauthenticated, _ := http.NewRequest("POST", automatic.URL+observability.FlowAnswerPath, bytes.NewBufferString(body))
	if err := auto.SignFlowAnswer(unauthenticated, []byte(body), identity, "flow-trigger-1", fmt.Sprintf("%064x", 1)); err != nil {
		t.Fatal(err)
	}
	denied, err := automatic.Client().Do(unauthenticated)
	if err != nil {
		t.Fatal(err)
	}
	denied.Body.Close()
	if denied.StatusCode != http.StatusUnauthorized {
		t.Fatal("signed claim without control authorization", denied.StatusCode)
	}
	receipts := map[int]string{}
	submit := func(target *httptest.Server, policy observability.CapacityPolicy, n int, content string, status int) {
		t.Helper()
		path := observability.FlowAnswerPath
		if receipts[n] != "" {
			path = observability.FlowAnswerResumePath
		}
		r, _ := http.NewRequest("POST", target.URL+path, bytes.NewBufferString(content))
		r.Header.Set("X-Lumo-Project", "forged")
		r.Header.Set("Authorization", "Bearer token")
		if policy.Mode != "" {
			if err := policy.SignAnswerAttempt(r, []byte(content), identity, "flow-trigger-1", fmt.Sprintf("%064x", n), receipts[n]); err != nil {
				t.Fatal(err)
			}
		}
		resp, err := target.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != status {
			t.Fatalf("request %d want %d got %d %s", n, status, resp.StatusCode, raw)
		}
		if (status == 425) != (resp.Header.Get("X-Lumo-Capacity") == "not-dispatched") {
			t.Fatal("only waiting can retry")
		}
		if status == 425 && resp.Header.Get("X-Lumo-Capacity-Reason") != "cooldown" {
			t.Fatal("missing reason")
		}
		if status == 425 {
			receipt := resp.Header.Get(observability.CapacityReceiptHeader)
			if !observability.ValidCapacityReceipt(receipt) || receipts[n] == receipt {
				t.Fatal("missing or stale receipt")
			}
			receipts[n] = receipt
		}
	}
	submit(ordinary, auto, 1, body, 404)
	submit(automatic, observability.CapacityPolicy{}, 1, body, 403)
	submit(automatic, shadow, 1, body, 403)
	submit(automatic, auto, 1, strings.Replace(body, `"messages"`, `"tools":[],"messages"`, 1), 400)
	submit(automatic, auto, 1, strings.Replace(body, `"messages"`, `"stream":true,"messages"`, 1), 400)
	submit(automatic, auto, 1, body, 502) // upstream 429. Never repeat a dispatched request.
	submit(automatic, auto, 1, body, 409)
	receipts[2] = strings.Repeat("0", 32)
	submit(automatic, auto, 2, body, 409)
	delete(receipts, 2)
	submit(automatic, auto, 2, body, 425)
	firstReceipt := receipts[2]
	submit(automatic, auto, 2, body, 425)
	currentReceipt := receipts[2]
	receipts[2] = firstReceipt
	submit(automatic, auto, 2, body, 409)
	receipts[2] = currentReceipt
	submit(automatic, auto, 2, strings.Replace(body, `"hi"`, `"bye"`, 1), 409)
	if calls.Load() != 1 {
		t.Fatalf("provider called %d times", calls.Load())
	}
	var count int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM llm_meter_intents`).Scan(&count); err != nil || count != 1 {
		t.Fatal("waiting created metering attempts", count, err)
	}
	submit(observer, shadow, 3, body, 502) // original behavior, no wait
	// Budget changes during the wait still prevent dispatch.
	if _, err = pool.Exec(ctx, `UPDATE llm_provider_usage SET retry_at=clock_timestamp()-interval '1 second'; UPDATE budget_trees SET budget=-100000 WHERE id='p1'`); err != nil {
		t.Fatal(err)
	}
	submit(automatic, auto, 2, body, 402)
	if _, err = pool.Exec(ctx, `UPDATE budget_trees SET budget=100000 WHERE id='p1'`); err != nil {
		t.Fatal(err)
	}
	submit(automatic, auto, 2, body, 200)
	submit(automatic, auto, 2, body, 409)
	if calls.Load() != 2 {
		t.Fatalf("provider called %d times", calls.Load())
	}
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM llm_meter_intents WHERE phase='settled' AND context->>'projectId'='p1' AND trace_id='flow-trigger-1'`).Scan(&count); err != nil || count != 1 {
		t.Fatal("wrong identity or duplicate settlement", count, err)
	}
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM llm_flow_capacity`).Scan(&count); err != nil || count != 2 {
		t.Fatal("shadow mode persisted wake", count, err)
	}
}
