package server_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/effects"
	"github.com/lumo-harness/platform/connector-gateway/internal/ratelimit"
)

func TestUnknownEffectInvestigationAndSeparatelyApprovedCompensation(t *testing.T) {
	var originalCalls, refundCalls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/create" {
			originalCalls.Add(1)
			conn, _, _ := w.(http.Hijacker).Hijack()
			_ = conn.Close()
			return
		}
		refundCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"refunded":true}`)
	}))
	t.Cleanup(up.Close)
	ts, pool, reg := setup(t, up.URL, domain.WebEgress{}, ratelimit.New(&fakeScripter{allow: 99}))
	connector := domain.Connector{ID: "business", Realm: "r1", Name: "Business", Protocol: domain.ProtocolREST, BaseURL: up.URL, Auth: domain.Auth{Kind: domain.AuthNone}, Roles: []string{"operator"}, Enabled: true, Egress: domain.Egress{AllowPrivateNetwork: true}, Operations: map[string]domain.Operation{
		"create": {Name: "create", Method: "POST", Path: "/create", Write: true},
		"refund": {Name: "refund", Method: "POST", Path: "/refund", Write: true, Compensates: "create"},
	}}
	if err := registerActive(context.Background(), reg, connector); err != nil {
		t.Fatal(err)
	}
	request := `{"operation":"create","body":{"id":1},"idempotencyKey":"business-1"}`
	resp, body := post(t, ts, "/connectors/business/invoke", request, idHeaders())
	var failure struct {
		Execution domain.ExecutionRef `json:"execution"`
	}
	if resp.StatusCode != 409 || json.Unmarshal([]byte(body), &failure) != nil || failure.Execution.ID == "" {
		t.Fatalf("unknown: %d %s", resp.StatusCode, body)
	}
	for i := 0; i < 2; i++ {
		resp, body = post(t, ts, "/connectors/business/invoke", request, idHeaders())
		if resp.StatusCode != 409 {
			t.Fatal(resp.StatusCode, body)
		}
	}
	if originalCalls.Load() != 1 {
		t.Fatal("unknown was dispatched again")
	}
	get := func(path string, headers map[string]string) (int, string) {
		t.Helper()
		r, _ := http.NewRequest("GET", ts.URL+path, nil)
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		response, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		b, _ := io.ReadAll(response.Body)
		return response.StatusCode, string(b)
	}
	status, body := get("/executions?limit=1", idHeaders())
	if status != 200 || !strings.Contains(body, failure.Execution.ID) {
		t.Fatalf("queue: %d %s", status, body)
	}
	wrong := idHeaders()
	wrong["X-Lumo-User"] = "other"
	if status, body = get("/executions/"+failure.Execution.ID, wrong); status != 404 {
		t.Fatalf("cross-owner receipt: %d %s", status, body)
	}
	// A changed registry from a second replica must revoke both queue and detail.
	if _, err := pool.Exec(context.Background(), `UPDATE connectors SET manifest=jsonb_set(manifest,'{roles}','["admin"]') WHERE id='business'`); err != nil {
		t.Fatal(err)
	}
	if status, body = get("/executions?limit=1", idHeaders()); status != 200 || strings.Contains(body, failure.Execution.ID) {
		t.Fatalf("revoked queue: %d %s", status, body)
	}
	if status, body = get("/executions/"+failure.Execution.ID, idHeaders()); status != 403 {
		t.Fatalf("revoked receipt: %d %s", status, body)
	}
	if _, err := pool.Exec(context.Background(), `UPDATE connectors SET manifest=jsonb_set(manifest,'{roles}','["operator"]') WHERE id='business'`); err != nil {
		t.Fatal(err)
	}
	compensation := map[string]any{"operation": "refund", "body": map[string]any{"id": 1}, "idempotencyKey": "refund-1", "compensates": failure.Execution.ID}
	raw, _ := json.Marshal(compensation)
	if response, b := post(t, ts, "/connectors/business/invoke", string(raw), idHeaders()); response.StatusCode != 400 {
		t.Fatalf("uninvestigated compensation: %d %s", response.StatusCode, b)
	}
	note := `{"outcome":"inconclusive","evidence":"provider-ticket:1","note":"Provider has not confirmed"}`
	if response, b := post(t, ts, "/executions/"+failure.Execution.ID+"/investigate", note, idHeaders()); response.StatusCode != 200 {
		t.Fatal(response.StatusCode, b)
	}
	if status, body = get("/executions", idHeaders()); status != 200 || !strings.Contains(body, failure.Execution.ID) {
		t.Fatal("inconclusive must remain pending", status, body)
	}
	note = `{"outcome":"effect_confirmed","evidence":"provider-ticket:1","note":"Provider confirmed resource exists","resourceId":"external-1","actor":"forged"}`
	if response, b := post(t, ts, "/executions/"+failure.Execution.ID+"/investigate", note, idHeaders()); response.StatusCode != 200 || strings.Contains(b, `"actor":"forged"`) || !strings.Contains(b, `"resourceId":"external-1"`) {
		t.Fatal(response.StatusCode, b)
	}
	if status, body = get("/executions", idHeaders()); status != 200 || strings.Contains(body, failure.Execution.ID) {
		t.Fatal("resolved candidate remained", status, body)
	}
	response, b := post(t, ts, "/connectors/business/invoke", string(raw), idHeaders())
	var pending struct {
		Approval struct {
			ID string `json:"id"`
		} `json:"approval"`
	}
	if response.StatusCode != 428 || json.Unmarshal([]byte(b), &pending) != nil || pending.Approval.ID == "" || refundCalls.Load() != 0 {
		t.Fatalf("compensation must independently wait for approval: %d %s", response.StatusCode, b)
	}
	approver := idHeaders()
	approver["X-Lumo-User"] = "independent"
	approver["X-Lumo-Roles"] = "admin"
	if response, b = post(t, ts, "/approvals/"+pending.Approval.ID+"/approve", `{}`, approver); response.StatusCode != 200 {
		t.Fatal(response.StatusCode, b)
	}
	compensation["approvalId"] = pending.Approval.ID
	raw, _ = json.Marshal(compensation)
	for i := 0; i < 2; i++ {
		if response, b = post(t, ts, "/connectors/business/invoke", string(raw), idHeaders()); response.StatusCode != 200 {
			t.Fatal(response.StatusCode, b)
		}
	}
	if refundCalls.Load() != 1 {
		t.Fatalf("compensation dispatched %d times", refundCalls.Load())
	}
	var state string
	if err := pool.QueryRow(context.Background(), `SELECT state FROM connector_executions WHERE id=$1`, failure.Execution.ID).Scan(&state); err != nil || state != effects.RecordUnknown {
		t.Fatal("original effect was rewritten", state, err)
	}
}

func TestApprovalRejectsManifestChangedByAnotherReplica(t *testing.T) {
	var calls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { calls.Add(1); _, _ = io.WriteString(w, `{}`) }))
	t.Cleanup(up.Close)
	ts, pool, reg := setup(t, up.URL, domain.WebEgress{}, ratelimit.New(&fakeScripter{allow: 99}))
	if err := registerActive(context.Background(), reg, domain.Connector{ID: "billing", Realm: "r1", Name: "Billing", Protocol: domain.ProtocolREST, BaseURL: up.URL, Auth: domain.Auth{Kind: domain.AuthNone}, Roles: []string{"operator"}, Enabled: true, Egress: domain.Egress{AllowPrivateNetwork: true}, Operations: map[string]domain.Operation{"write": {Name: "write", Method: "POST", Path: "/write", Write: true, Sensitivity: "high"}}}); err != nil {
		t.Fatal(err)
	}
	resp, body := post(t, ts, "/connectors/billing/invoke", `{"operation":"write","body":{"id":1}}`, idHeaders())
	var pending struct {
		Approval struct {
			ID string `json:"id"`
		} `json:"approval"`
	}
	if resp.StatusCode != 428 || json.Unmarshal([]byte(body), &pending) != nil {
		t.Fatal(resp.StatusCode, body)
	}
	approver := idHeaders()
	approver["X-Lumo-User"] = "independent"
	approver["X-Lumo-Roles"] = "admin"
	if resp, body = post(t, ts, "/approvals/"+pending.Approval.ID+"/approve", `{}`, approver); resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode, body)
	}
	if _, err := pool.Exec(context.Background(), `UPDATE connectors SET version=version+1 WHERE id='billing'`); err != nil {
		t.Fatal(err)
	}
	resp, body = post(t, ts, "/connectors/billing/invoke", `{"operation":"write","body":{"id":1},"approvalId":"`+pending.Approval.ID+`"}`, idHeaders())
	if resp.StatusCode != 409 || calls.Load() != 0 {
		t.Fatalf("old approval dispatched new version: %d %s calls=%d", resp.StatusCode, body, calls.Load())
	}
}
