package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestTrustedDeliveryHTTPScopesAndCurrentReviewAuthority(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `INSERT INTO governance_roles(realm,id,name,status)VALUES('r1','delivery','Delivery','active');INSERT INTO governance_role_permissions(realm,role_id,action,effect)VALUES('r1','delivery','task:delegate','allow');INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by)VALUES('r1','worker','delivery','u1'),('r1','u1','delivery','u1')`); err != nil {
		t.Fatal(err)
	}
	_, _, err := st.CreateDelegatedTaskWithRun(ctx, domain.DelegatedTask{ID: "task", Realm: "r1", Title: "Human report", Intent: "Produce report", RequesterUserID: "u1", AssigneeUserID: "worker", AssigneeWorkerID: "user:worker", State: "RUNNING", BusinessState: domain.BusinessExecuting}, domain.TaskRun{ID: "run", WorkerID: "user:worker", AssignedNodeID: "node", State: "RUNNING", SessionRef: "session"})
	if err != nil {
		t.Fatal(err)
	}
	handler := receiptHTTPHandler(t, st)
	base := "/v1/tasks/task/runs/run/trusted-delivery"
	req := func(method, path, user, body string) *httptest.ResponseRecorder {
		return reviewHTTPRequest(handler, method, path, "", "r1", user, "delivery", body)
	}
	w := req(http.MethodPut, base+"/prepare", "u1", `{"kind":"human","node_id":"node","session_ref":"session"}`)
	if w.Code != 403 {
		t.Fatalf("nonexecutor prepared: %d %s", w.Code, w.Body)
	}
	w = req(http.MethodPut, base+"/prepare", "worker", `{"kind":"human","node_id":"node","session_ref":"session","proven":true}`)
	if w.Code != 400 {
		t.Fatalf("unknown flag accepted: %d %s", w.Code, w.Body)
	}
	w = req(http.MethodPut, base+"/prepare", "worker", `{"kind":"human","node_id":"node","session_ref":"session"}`)
	if w.Code != 200 {
		t.Fatalf("prepare: %d %s", w.Code, w.Body)
	}
	var d domain.TrustedDelivery
	if err = json.Unmarshal(w.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"contract_digest": d.ContractDigest, "result": domain.TaskResult{TaskID: "task", RunID: "run", NodeID: "node", SessionRef: "session", State: "COMPLETED", Summary: "report", Output: json.RawMessage(`[{"type":"text","text":"report"}]`)}})
	w = req(http.MethodPut, base+"/result", "worker", string(body))
	if w.Code != 200 {
		t.Fatalf("submit: %d %s", w.Code, w.Body)
	}
	if err = json.Unmarshal(w.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	review, _ := json.Marshal(domain.TrustedDeliveryReview{ContractDigest: d.ContractDigest, ManifestDigest: d.ManifestDigest, Verdict: "approve"})
	w = req(http.MethodPost, base+"/review", "worker", string(review))
	if w.Code != 403 {
		t.Fatalf("self reviewed: %d %s", w.Code, w.Body)
	}
	w = req(http.MethodPost, base+"/review", "u1", string(review))
	if w.Code != 200 {
		t.Fatalf("review: %d %s", w.Code, w.Body)
	}
	if _, err = pool.Exec(ctx, `DELETE FROM governance_user_roles WHERE realm='r1' AND user_id='u1'`); err != nil {
		t.Fatal(err)
	}
	w = req(http.MethodPost, base+"/review", "u1", string(review))
	if w.Code != 403 {
		t.Fatalf("revoked reviewer accepted using old headers: %d %s", w.Code, w.Body)
	}
	w = req(http.MethodGet, base, "u2", "")
	if w.Code != 403 {
		t.Fatalf("nonparticipant read: %d %s", w.Code, w.Body)
	}
}

func TestTrustedDeliveryRuntimeRoutesRequireServiceToken(t *testing.T) {
	mux := http.NewServeMux()
	newTestServer(t, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, ControlPlaneToken: "runtime"}).Register(mux)
	for _, suffix := range []string{"prepare", "result", "effects/effect"} {
		w := reviewHTTPRequest(mux, http.MethodPut, "/v1/runtime/task-runs/run/trusted-delivery/"+suffix, "", "r1", "admin", "platform_admin", `{}`)
		if w.Code != 401 {
			t.Fatalf("%s trusted browser roles: %d", suffix, w.Code)
		}
	}
}

func TestTrustedDeliveryRuntimeHTTPPreservesToolEvidenceAndInterruptedState(t *testing.T) {
	for _, state := range []string{"COMPLETED", "CANCELLED"} {
		t.Run(state, func(t *testing.T) {
			st, pool := receiptHTTPStore(t)
			ctx := context.Background()
			if _, err := pool.Exec(ctx, `INSERT INTO governance_roles(realm,id,name,status)VALUES('r1','delivery','Delivery','active');INSERT INTO governance_role_permissions(realm,role_id,action,effect)VALUES('r1','delivery','task:delegate','allow');INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by)VALUES('r1','worker','delivery','u1'),('r1','u1','delivery','u1');
		INSERT INTO governance_agent_presets(realm,id,name,owner_user_id,status,provider,model_ref,connector_ids,knowledge_space_ids,revision,max_concurrency)VALUES('r1','agent','Agent','worker','active','provider','model','["crm"]','[]',1,2);
		INSERT INTO governance_worker_heartbeats(realm,worker_id,node_id,instance_id,preset_revision,max_concurrency,status)VALUES('r1','agent:agent','node','boot',1,2,'active')`); err != nil {
				t.Fatal(err)
			}
			if _, _, err := st.CreateDelegatedTaskWithRun(ctx, domain.DelegatedTask{ID: "task", Realm: "r1", Title: "Task", Intent: "Use CRM evidence", RequesterUserID: "u1", AssigneeUserID: "worker", AssigneeWorkerID: "agent:agent", State: "RUNNING", BusinessState: domain.BusinessExecuting}, domain.TaskRun{ID: "run", WorkerID: "agent:agent", AssignedNodeID: "node", State: "RUNNING", SessionRef: "session"}); err != nil {
				t.Fatal(err)
			}
			s, err := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), ControlPlaneToken: "service"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			mux := http.NewServeMux()
			s.Register(mux)
			base := "/v1/runtime/task-runs/run/trusted-delivery"
			request := func(path string, body any) *httptest.ResponseRecorder {
				raw, _ := json.Marshal(body)
				return reviewHTTPRequest(mux, http.MethodPut, path, "service", "r1", "", "", string(raw))
			}
			w := request(base+"/prepare", map[string]any{"kind": "agent", "node_id": "node", "session_ref": "session", "preset_revision": 1, "execution_context": map[string]any{"engine": "provider", "model": "model", "context_digest": strings.Repeat("a", 64), "capabilities": []string{"connector:crm"}}})
			if w.Code != 200 {
				t.Fatalf("prepare: %d %s", w.Code, w.Body)
			}
			var d domain.TrustedDelivery
			if err = json.Unmarshal(w.Body.Bytes(), &d); err != nil {
				t.Fatal(err)
			}
			effect := domain.DeliveryEffect{ID: "call", ContractDigest: d.ContractDigest, Capability: "connector:crm", RequestDigest: strings.Repeat("b", 64), State: "pending"}
			if w = request(base+"/effects/call", effect); w.Code != 200 {
				t.Fatalf("pending: %d %s", w.Code, w.Body)
			}
			if state == "COMPLETED" {
				effect.State = "completed"
				effect.ReceiptDigest = strings.Repeat("c", 64)
				effect.ExternalID = "gateway-call"
				if w = request(base+"/effects/call", effect); w.Code != 200 {
					t.Fatalf("terminal: %d %s", w.Code, w.Body)
				}
			}
			output := `[{"type":"text","text":"Final response"},{"type":"text","text":"{\"phase\":\"result\",\"result\":{\"actual\":\"Complete remote output\"}}"}]`
			result := domain.TaskResult{TaskID: "task", RunID: "run", NodeID: "node", SessionRef: "session", State: state, Summary: "Tool execution", Output: json.RawMessage(output)}
			w = request(base+"/result", map[string]any{"contract_digest": d.ContractDigest, "effects_complete": state == "COMPLETED", "execution_stopped": true, "result": result})
			if w.Code != 200 {
				t.Fatalf("result: %d %s", w.Code, w.Body)
			}
			if err = json.Unmarshal(w.Body.Bytes(), &d); err != nil {
				t.Fatal(err)
			}
			if state == "COMPLETED" {
				if d.Manifest == nil || len(d.Manifest.Output.Entries) != 2 || !strings.Contains(d.Manifest.Output.Entries[1].Text, "Complete remote output") {
					t.Fatalf("real output omitted: %+v", d.Manifest)
				}
			} else {
				if d.Manifest != nil || d.Interruption == nil || !d.Interruption.ExecutionStopped || d.Interruption.Effects[0].State != "pending" {
					t.Fatalf("unknown impact relabeled: %+v", d)
				}
			}
		})
	}
}
