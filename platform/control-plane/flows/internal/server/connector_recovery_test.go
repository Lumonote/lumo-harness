package server_test

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func writeApprovalFixture(w http.ResponseWriter, id, connector, operation, status string, expiry time.Time) {
	_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "realm": "r1", "requester_user_id": "author", "project_id": "p", "connector_id": connector, "operation": operation, "status": status, "expires_at": expiry})
}

func TestConnectorCompletedReceiptRequiredBeforeDownstream(t *testing.T) {
	for _, operator := range []string{"connector.invoke", "tool.invoke"} {
		for i, raw := range []string{`{}`, `null`, `{"status":200,"execution":{"id":"effect","state":"unknown"}}`, `{"status":200,"execution":{"id":"effect","state":"running"}}`, `{"status":200,"execution":{"state":"completed"}}`, `{"execution":{"id":"effect","state":"completed"}}`} {
			t.Run(fmt.Sprintf("%s-%d", operator, i), func(t *testing.T) {
				testDSN(t)
				var calls atomic.Int32
				upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); _, _ = w.Write([]byte(raw)) }))
				defer upstream.Close()
				ts, pool, seed := newTestServer(t, engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"})
				seed("p", map[string]string{"author": "owner"})
				def := fmt.Sprintf(`{"nodes":[{"id":"write","operator":%q,"config":{"connectorId":"c","operation":"write"}},{"id":"after","operator":"echo"}],"edges":[{"from":"write","to":"after"}]}`, operator)
				f := publishDurableFlow(t, store.New(pool), "incomplete", json.RawMessage(def))
				response, body := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{}}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
				receipt := readManualResult(t, fmt.Sprintf("%s/v1/flows/%s/runs/%s/result", ts.URL, f.ID, response.Header.Get("X-Lumo-Flow-Run")))
				if response.StatusCode != 422 || calls.Load() != 1 || len(receipt.Nodes) != 1 || receipt.Nodes[0].Status != "unknown" {
					t.Fatalf("unconfirmed effect advanced: %d %s %+v", response.StatusCode, body, receipt)
				}
			})
		}
	}
}

func TestExpiredApprovalExplicitRenewalPreservesEffectKeyAndAudit(t *testing.T) {
	testDSN(t)
	var posts atomic.Int32
	var mu sync.Mutex
	var key string
	var requests []map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Lumo-User") != "author" || r.Header.Get("X-Lumo-Project") != "p" {
			t.Error("lost recovery identity")
		}
		if r.Method == "GET" {
			id := strings.TrimPrefix(r.URL.Path, "/approvals/")
			status, expiry := "approved", time.Now().Add(time.Hour)
			if id == "expired" {
				status = "pending"
				expiry = time.Now().Add(-time.Hour)
			}
			writeApprovalFixture(w, id, "c", "write", status, expiry)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		defer mu.Unlock()
		requests = append(requests, body)
		n := posts.Add(1)
		if key == "" {
			key = body["idempotencyKey"].(string)
		}
		if key != body["idempotencyKey"] {
			t.Error("renewal changed effect key")
		}
		if n < 3 {
			if body["approvalId"] != nil {
				t.Errorf("stale approval was dispatched: %v", body)
			}
			id := "expired"
			if n == 2 {
				id = "renewed"
			}
			w.WriteHeader(428)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": "approval_required", "approval": map[string]any{"id": id}})
			return
		}
		if body["approvalId"] != "renewed" {
			t.Errorf("wrong renewed approval: %v", body)
		}
		_, _ = w.Write([]byte(`{"status":200,"execution":{"id":"confirmed","state":"completed"}}`))
	}))
	defer upstream.Close()
	ts, pool, seed := newTestServer(t, engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"})
	seed("p", map[string]string{"author": "owner", "other": "editor"})
	f := publishDurableFlow(t, store.New(pool), "renewal", json.RawMessage(`{"nodes":[{"id":"write","operator":"connector.invoke","config":{"connectorId":"c","operation":"write"}}],"edges":[]}`))
	headers := auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"})
	response, _ := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{"intent":"original"}}`, headers)
	path := fmt.Sprintf("%s/v1/flows/%s/runs/%s", ts.URL, f.ID, response.Header.Get("X-Lumo-Flow-Run"))
	for i := 0; i < 2; i++ {
		response, body := do(t, "POST", path+"/resume", `{}`, headers)
		if response.StatusCode != 202 || posts.Load() != 1 {
			t.Fatalf("expired approval resubmitted %d %s posts=%d", response.StatusCode, body, posts.Load())
		}
	}
	receipt := readManualResult(t, path+"/result")
	if !receipt.Nodes[0].RenewableApproval || receipt.Nodes[0].RecoveryReason != "approval_expired" {
		t.Fatalf("renewal action absent: %+v", receipt.Nodes)
	}
	response, _ = do(t, "POST", path+"/nodes/write/renew-approval", `{"attempt":1}`, auth("other", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
	if response.StatusCode != 403 {
		t.Fatalf("other executor renewed %d", response.StatusCode)
	}
	var wg sync.WaitGroup
	statuses := make(chan int, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			response, _ := do(t, "POST", path+"/nodes/write/renew-approval", `{"attempt":1}`, headers)
			statuses <- response.StatusCode
		}()
	}
	wg.Wait()
	close(statuses)
	success, conflict := 0, 0
	for status := range statuses {
		if status == 200 {
			success++
		} else if status == 409 {
			conflict++
		} else {
			t.Errorf("renew status %d", status)
		}
	}
	if success != 1 || conflict != 1 {
		t.Fatalf("duplicate renewal %d %d", success, conflict)
	}
	var audit int
	err := pool.QueryRow(context.Background(), `SELECT count(*) FROM flow_approval_renewals WHERE approval_id='expired' AND actor='author'`).Scan(&audit)
	if err != nil || audit != 1 {
		t.Fatalf("audit %d %v", audit, err)
	}
	for _, want := range []int{202, 200} {
		response, body := do(t, "POST", path+"/resume", `{}`, headers)
		if response.StatusCode != want {
			t.Fatalf("renewed resume %d %s", response.StatusCode, body)
		}
	}
	receipt = readManualResult(t, path+"/result")
	if receipt.Status != "succeeded" || receipt.Nodes[0].Attempt != 1 || posts.Load() != 3 {
		t.Fatalf("renewal receipt %+v", receipt)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, request := range requests {
		body := request["body"].(map[string]any)
		if body["intent"] != "original" {
			t.Errorf("frozen payload changed: %v", body)
		}
	}
}

func TestApprovalRecoveryNeverRenewsRejectedConsumedOrMismatched(t *testing.T) {
	for _, state := range []string{"rejected", "cancelled", "consumed", "mismatch", "approved-invalid", "pending", "unavailable"} {
		t.Run(state, func(t *testing.T) {
			testDSN(t)
			var posts atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "GET" {
					if state == "unavailable" {
						w.WriteHeader(503)
						return
					}
					status, connector := state, "c"
					if state == "mismatch" {
						status = "expired"
						connector = "wrong"
					}
					if state == "approved-invalid" {
						status = "approved"
					}
					writeApprovalFixture(w, "a", connector, "write", status, time.Now().Add(time.Hour))
					return
				}
				if posts.Add(1) == 1 {
					w.WriteHeader(428)
					_, _ = w.Write([]byte(`{"code":"approval_required","approval":{"id":"a"}}`))
					return
				}
				w.WriteHeader(409)
				_, _ = w.Write([]byte(`{"code":"approval_invalid"}`))
			}))
			defer upstream.Close()
			ts, pool, seed := newTestServer(t, engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"})
			seed("p", map[string]string{"author": "owner"})
			f := publishDurableFlow(t, store.New(pool), "reject", json.RawMessage(`{"nodes":[{"id":"write","operator":"connector.invoke","config":{"connectorId":"c","operation":"write"}},{"id":"after","operator":"echo"}],"edges":[{"from":"write","to":"after"}]}`))
			headers := auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"})
			response, _ := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{}}`, headers)
			path := fmt.Sprintf("%s/v1/flows/%s/runs/%s", ts.URL, f.ID, response.Header.Get("X-Lumo-Flow-Run"))
			_, _ = do(t, "POST", path+"/resume", `{}`, headers)
			receipt := readManualResult(t, path+"/result")
			want := "failed"
			if state == "consumed" || state == "mismatch" {
				want = "unknown"
			}
			if state == "pending" || state == "unavailable" {
				want = "waiting"
			}
			if len(receipt.Nodes) != 1 || receipt.Nodes[0].Status != want || receipt.Nodes[0].RenewableApproval {
				t.Fatalf("bad recovery %+v", receipt)
			}
			response, _ = do(t, "POST", path+"/nodes/write/renew-approval", `{"attempt":1}`, headers)
			if response.StatusCode != 409 {
				t.Fatalf("unsafe renewal %d", response.StatusCode)
			}
			expectedPosts := int32(1)
			if state == "approved-invalid" {
				expectedPosts = 2
			}
			if posts.Load() != expectedPosts {
				t.Fatalf("unexpected dispatch %d", posts.Load())
			}
		})
	}
}

func TestCompensationWaitsDurablyForInvestigationThenNewApproval(t *testing.T) {
	testDSN(t)
	var investigated atomic.Bool
	var writes, undo atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			if strings.HasPrefix(r.URL.Path, "/approvals/") {
				writeApprovalFixture(w, "compensation", "c", "undo", "approved", time.Now().Add(time.Hour))
				return
			}
			investigations := []any{}
			if investigated.Load() {
				investigations = append(investigations, map[string]string{"outcome": "effect_confirmed"})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "original", "connectorId": "c", "state": "completed", "investigations": investigations})
			return
		}
		var request map[string]any
		_ = json.NewDecoder(r.Body).Decode(&request)
		if request["operation"] == "write" {
			writes.Add(1)
			_, _ = w.Write([]byte(`{"status":200,"execution":{"id":"original","state":"completed"}}`))
			return
		}
		if !investigated.Load() || request["compensates"] != "original" {
			t.Errorf("uninvestigated compensation %v", request)
		}
		if undo.Add(1) == 1 {
			if request["approvalId"] != nil {
				t.Error("inherited approval")
			}
			w.WriteHeader(428)
			_, _ = w.Write([]byte(`{"code":"approval_required","approval":{"id":"compensation"}}`))
			return
		}
		if request["approvalId"] != "compensation" {
			t.Error("new approval missing")
		}
		_, _ = w.Write([]byte(`{"status":200,"execution":{"id":"undo-effect","state":"completed"}}`))
	}))
	defer upstream.Close()
	ts, pool, seed := newTestServer(t, engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"})
	seed("p", map[string]string{"author": "owner", "reviewer": "editor"})
	f := publishDurableFlow(t, store.New(pool), "investigation", json.RawMessage(`{"nodes":[{"id":"write","operator":"connector.invoke","config":{"connectorId":"c","operation":"write"}},{"id":"review","operator":"human.approval","config":{"title":"Confirm undo","approverUsers":["reviewer"]}},{"id":"undo","operator":"connector.compensate","config":{"connectorId":"c","operation":"undo","sourceNode":"write"}}],"edges":[{"from":"write","to":"review"},{"from":"review","to":"undo"}]}`))
	headers := auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"})
	response, _ := do(t, "POST", ts.URL+"/v1/flows/"+f.ID+"/run", `{"input":{}}`, headers)
	path := fmt.Sprintf("%s/v1/flows/%s/runs/%s", ts.URL, f.ID, response.Header.Get("X-Lumo-Flow-Run"))
	_, _ = do(t, "POST", path+"/nodes/review/decision", `{"attempt":1,"decision":"approve"}`, auth("reviewer", "r1", nil))
	for i := 0; i < 2; i++ {
		response, body := do(t, "POST", path+"/resume", `{}`, headers)
		if response.StatusCode != 202 || undo.Load() != 0 || writes.Load() != 1 {
			t.Fatalf("investigation wait %d %s", response.StatusCode, body)
		}
	}
	receipt := readManualResult(t, path+"/result")
	for _, node := range receipt.Nodes {
		if node.NodeID == "undo" && (node.RecoveryReason != "compensation_investigation_required" || node.ExecutionRef != "original" || node.RenewableApproval) {
			t.Fatalf("missing investigation action %+v", node)
		}
	}
	investigated.Store(true)
	for _, want := range []int{202, 200} {
		response, body := do(t, "POST", path+"/resume", `{}`, headers)
		if response.StatusCode != want {
			t.Fatalf("compensation recovery %d %s", response.StatusCode, body)
		}
	}
	if writes.Load() != 1 || undo.Load() != 2 {
		t.Fatalf("effects repeated writes=%d undo=%d", writes.Load(), undo.Load())
	}
}
