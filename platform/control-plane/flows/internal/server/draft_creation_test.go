package server_test

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type candidateResponse struct {
	Flow       domain.Flow       `json:"flow"`
	Definition domain.Definition `json:"definition"`
	Preview    engine.Preview    `json:"preview"`
	Source     map[string]any    `json:"source"`
}

func TestGeneratedFlowUsesRealGatewayCallerAndCreatesEditablePrivateDraft(t *testing.T) {
	testDSN(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/v1/chat/completions" || r.Header.Get("X-Lumo-Realm") != "r1" || r.Header.Get("X-Lumo-User") != "author" || r.Header.Get("X-Lumo-Project") != "p" || r.Header.Get("X-Lumo-Dept") != "ops" || r.Header.Get("X-Lumo-Roles") != "manager" || r.Header.Get("Authorization") != "Bearer token" {
			t.Errorf("lost model authority %s %v", r.URL.Path, r.Header)
		}
		var request map[string]any
		_ = json.NewDecoder(r.Body).Decode(&request)
		if request["model"] != "registered-alias" || request["stream"] != false {
			t.Errorf("wrong model request %v", request)
		}
		messages := request["messages"].([]any)
		prompt := messages[1].(map[string]any)["content"].(string)
		if messages[0].(map[string]any)["role"] != "system" || !strings.Contains(messages[0].(map[string]any)["content"].(string), "catalog") {
			t.Error("missing controlled schema prompt")
		}
		content := fmt.Sprintf(`{"nodes":[{"id":%q,"operator":"echo"}],"edges":[]}`, prompt)
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"finish_reason": "stop", "message": map[string]any{"content": content}}}})
	}))
	defer upstream.Close()
	ts, pool, seed := newTestServer(t, engine.RuntimeConfig{LLMURL: upstream.URL, ControlToken: "token"})
	seed("p", map[string]string{"author": "owner", "other": "editor"})
	headers := auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager", "X-Lumo-Dept": "ops"})
	for _, id := range []string{"modelA", "modelB"} {
		request := fmt.Sprintf(`{"name":%q,"instruction":%q,"model":"registered-alias"}`, id, id)
		response, body := do(t, "POST", ts.URL+"/v1/projects/p/flows/generate", request, headers)
		if response.StatusCode != 201 {
			t.Fatalf("generate %d %s", response.StatusCode, body)
		}
		var candidate candidateResponse
		if err := json.Unmarshal([]byte(body), &candidate); err != nil {
			t.Fatal(err)
		}
		if candidate.Flow.Status != "draft" || candidate.Flow.Visibility != "private" || candidate.Flow.Version != 0 || candidate.Definition.Nodes[0].ID != id || !candidate.Preview.Valid || candidate.Preview.EffectsDispatched || candidate.Source["model"] != "registered-alias" {
			t.Fatalf("not a model draft %+v", candidate)
		}
		edit, _ := json.Marshal(map[string]any{"name": id + " edited", "expectedUpdatedAt": candidate.Flow.UpdatedAt, "definition": map[string]any{"nodes": []any{map[string]string{"id": "edited", "operator": "echo"}}, "edges": []any{}}})
		response, body = do(t, "PATCH", ts.URL+"/v1/flows/"+candidate.Flow.ID+"/management", string(edit), headers)
		if response.StatusCode != 200 {
			t.Fatalf("generated draft not editable %d %s", response.StatusCode, body)
		}
		response, _ = do(t, "GET", ts.URL+"/v1/flows/"+candidate.Flow.ID+"/management", "", auth("other", "r1", nil))
		if response.StatusCode != 404 {
			t.Fatalf("private draft leaked %d", response.StatusCode)
		}
	}
	var versions, runs, sources int
	err := pool.QueryRow(context.Background(), `SELECT (SELECT count(*) FROM flow_versions),(SELECT count(*) FROM flow_runs),(SELECT count(*) FROM flow_draft_sources WHERE source->>'kind'='generated')`).Scan(&versions, &runs, &sources)
	if err != nil || versions != 0 || runs != 0 || sources != 2 || calls.Load() != 2 {
		t.Fatalf("generation executed graph or lost provenance versions=%d runs=%d sources=%d calls=%d err=%v", versions, runs, sources, calls.Load(), err)
	}
}

func TestGeneratedDefinitionRejectsMalformedUnsafeOrIncompleteModelOutput(t *testing.T) {
	cases := []struct {
		name, content, finish string
		status                int
	}{
		{"prose", "Here is your flow: {}", "stop", 422},
		{"duplicate", `{"nodes":[{"id":"a","operator":"echo","operator":"connector.invoke"}],"edges":[]}`, "stop", 422},
		{"cycle", `{"nodes":[{"id":"a","operator":"echo"}],"edges":[{"from":"a","to":"a"}]}`, "stop", 422},
		{"authority", `{"nodes":[{"id":"a","operator":"echo","config":{"roles":["admin"]}}],"edges":[]}`, "stop", 422},
		{"schema", `{"nodes":[{"id":"a","operator":"echo","inputSchema":{"$ref":"https://untrusted/schema"}}],"edges":[]}`, "stop", 422},
		{"missing-target", `{"nodes":[{"id":"a","operator":"connector.invoke"}],"edges":[]}`, "stop", 422},
		{"cross-project", `{"nodes":[{"id":"a","operator":"delegation.create","config":{"projectId":"other","assigneeWorkerId":"w","intent":"task"}}],"edges":[]}`, "stop", 422},
		{"truncated", `{"nodes":[{"id":"a","operator":"echo"}],"edges":[]}`, "length", 502},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			testDSN(t)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"finish_reason": tc.finish, "message": map[string]any{"content": tc.content}}}})
			}))
			defer upstream.Close()
			ts, pool, seed := newTestServer(t, engine.RuntimeConfig{LLMURL: upstream.URL, ConnectorURL: upstream.URL, GovernanceURL: upstream.URL, ControlToken: "token"})
			seed("p", map[string]string{"author": "owner"})
			response, body := do(t, "POST", ts.URL+"/v1/projects/p/flows/generate", `{"name":"invalid","instruction":"create draft","model":"registered-alias"}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
			if response.StatusCode != tc.status {
				t.Fatalf("invalid output accepted %d %s", response.StatusCode, body)
			}
			var count int
			_ = pool.QueryRow(context.Background(), `SELECT count(*) FROM flows`).Scan(&count)
			if count != 0 {
				t.Error("invalid draft persisted")
			}
		})
	}
}

func TestGenerationRechecksMembershipAfterModelCall(t *testing.T) {
	testDSN(t)
	arrived, release := make(chan struct{}), make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(arrived)
		<-release
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"{\"nodes\":[{\"id\":\"a\",\"operator\":\"echo\"}],\"edges\":[]}"}}]}`))
	}))
	defer upstream.Close()
	ts, pool, seed := newTestServer(t, engine.RuntimeConfig{LLMURL: upstream.URL, ControlToken: "token"})
	seed("p", map[string]string{"author": "owner"})
	done := make(chan int, 1)
	go func() {
		response, _ := do(t, "POST", ts.URL+"/v1/projects/p/flows/generate", `{"name":"revoked","instruction":"make draft","model":"m"}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
		done <- response.StatusCode
	}()
	<-arrived
	if _, err := pool.Exec(context.Background(), `DELETE FROM project_members WHERE user_id='author'`); err != nil {
		t.Error(err)
	}
	close(release)
	if status := <-done; status != 403 {
		t.Fatalf("revoked user persisted draft %d", status)
	}
	var count int
	_ = pool.QueryRow(context.Background(), `SELECT count(*) FROM flows`).Scan(&count)
	if count != 0 {
		t.Fatal("revoked generation persisted")
	}
}

func TestBusinessTemplatesInstantiateSameDefinitionWithoutDispatch(t *testing.T) {
	testDSN(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(500) }))
	defer upstream.Close()
	ts, pool, seed := newTestServer(t, engine.RuntimeConfig{KnowledgeURL: upstream.URL, LLMURL: upstream.URL, ConnectorURL: upstream.URL, GovernanceURL: upstream.URL, ControlToken: "token", IdentitySecret: strings.Repeat("s", 32)})
	seed("p", map[string]string{"author": "owner", "reviewer": "editor", "viewer": "viewer"})
	response, body := do(t, "GET", ts.URL+"/v1/projects/p/flow-templates", "", auth("author", "r1", nil))
	if response.StatusCode != 200 || !strings.Contains(string(body), "parallel-review-write") || !strings.Contains(string(body), "approval-delegation") || !strings.Contains(body, "weekly-report") || !strings.Contains(body, "knowledge-update") || !strings.Contains(body, "customer-routing") {
		t.Fatalf("catalog %d %s", response.StatusCode, body)
	}
	for _, request := range []string{
		`{"templateId":"parallel-review-write","name":"parallel","parameters":{"leftQuery":"policy A","rightQuery":"policy B","connectorId":"business","operation":"write","approverUsers":["reviewer"]}}`,
		`{"templateId":"approval-delegation","name":"delegation","parameters":{"assigneeWorkerId":"agent:worker","intent":"review case","approverUsers":["reviewer"]}}`,
		`{"templateId":"customer-routing","name":"customer","parameters":{"assigneeWorkerId":"agent:worker","intent":"follow up","approverUsers":["reviewer"]}}`,
		`{"templateId":"knowledge-update","name":"update","parameters":{"sourceQuery":"policy","connectorId":"business","operation":"write","approverUsers":["reviewer"],"pathParams":{"folder":"team"},"outputSchema":{"type":"object","properties":{"content":{"type":"string"}},"required":["content"]}}}`,
		`{"templateId":"weekly-report","name":"weekly","parameters":{"sourceQuery":"weekly progress","reportGoal":"risks and next steps","model":"registered-model","connectorId":"business","operation":"write","approverUsers":["reviewer"],"pathParams":{},"outputSchema":{"type":"object","properties":{"content":{"type":"string"}},"required":["content"]}}}`,
	} {
		response, body := do(t, "POST", ts.URL+"/v1/projects/p/flows/from-template", request, auth("author", "r1", nil))
		if response.StatusCode != 201 {
			t.Fatalf("template %d %s", response.StatusCode, body)
		}
		var candidate candidateResponse
		_ = json.Unmarshal([]byte(body), &candidate)
		if candidate.Source["kind"] != "template" || !candidate.Preview.Valid || candidate.Preview.EffectsDispatched || candidate.Flow.Status != "draft" {
			t.Fatalf("invalid template %+v", candidate)
		}
		response, body = do(t, "GET", ts.URL+"/v1/flows/"+candidate.Flow.ID+"/management", "", auth("author", "r1", nil))
		if response.StatusCode != 200 || !strings.Contains(string(body), `"edit":true`) {
			t.Fatalf("not editable %d %s", response.StatusCode, body)
		}
		for _, node := range candidate.Definition.Nodes {
			if node.Operator == "delegation.create" && node.Config["projectId"] != "p" {
				t.Fatal("template trusted project lost")
			}
		}
	}
	for _, request := range []string{
		`{"templateId":"approval-delegation","name":"bad","parameters":{"assigneeWorkerId":"w","intent":"x","approverUsers":["author"]}}`,
		`{"templateId":"approval-delegation","name":"bad","parameters":{"assigneeWorkerId":"w","intent":"x","approverUsers":["reviewer"],"projectId":"evil"}}`,
		`{"templateId":"approval-delegation","name":"bad","parameters":{"assigneeWorkerId":"w","intent":"x","approverUsers":"reviewer"}}`,
	} {
		response, _ := do(t, "POST", ts.URL+"/v1/projects/p/flows/from-template", request, auth("author", "r1", nil))
		if response.StatusCode != 400 {
			t.Fatalf("bad params accepted %d", response.StatusCode)
		}
	}
	response, _ = do(t, "GET", ts.URL+"/v1/projects/p/flow-templates", "", auth("viewer", "r1", nil))
	if response.StatusCode != 403 {
		t.Fatalf("viewer creation allowed %d", response.StatusCode)
	}
	var runs, versions int
	_ = pool.QueryRow(context.Background(), `SELECT (SELECT count(*) FROM flow_runs),(SELECT count(*) FROM flow_versions)`).Scan(&runs, &versions)
	if calls.Load() != 0 || runs != 0 || versions != 0 {
		t.Fatalf("template dispatched calls=%d runs=%d versions=%d", calls.Load(), runs, versions)
	}
}

func TestBusinessTemplatePublishedDefinitionRunsReviewedDataThroughRuntime(t *testing.T) {
	for _, template := range []string{"parallel-review-write", "approval-delegation", "customer-routing"} {
		t.Run(template, func(t *testing.T) {
			testDSN(t)
			var queries, writes, delegations atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Lumo-User") != "author" || r.Header.Get("X-Lumo-Project") != "p" {
					t.Error("template changed executor")
				}
				if r.Method == "GET" {
					writeApprovalFixture(w, "write-approval", "business", "write", "approved", time.Now().Add(time.Hour))
					return
				}
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				switch r.URL.Path {
				case "/seam/knowledge/query":
					queries.Add(1)
					args := body["args"].([]any)
					query := args[0].(map[string]any)["text"]
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "value": map[string]any{"query": query}})
				case "/connectors/business/invoke":
					payload := body["body"].(map[string]any)
					if payload["left"].(map[string]any)["query"] != "policy A" || payload["right"].(map[string]any)["query"] != "policy B" {
						t.Errorf("reviewed evidence missing %v", body)
					}
					if writes.Add(1) == 1 {
						w.WriteHeader(428)
						_, _ = w.Write([]byte(`{"code":"approval_required","approval":{"id":"write-approval"}}`))
						return
					}
					if body["approvalId"] != "write-approval" {
						t.Error("gateway approval missing")
					}
					_, _ = w.Write([]byte(`{"status":200,"execution":{"id":"write","state":"completed"}}`))
				case "/v1/delegations":
					delegations.Add(1)
					if body["project_id"] != "p" || body["assignee_worker_id"] != "agent:worker" || !strings.Contains(body["intent"].(string), "original-input") {
						t.Errorf("template delegation lost target/input %v", body)
					}
					_, _ = w.Write([]byte(`{"task":{"id":"task","realm":"r1","project_id":"p","requester_user_id":"author"},"run":{"id":"run","realm":"r1","task_id":"task","worker_id":"agent:worker"}}`))
				default:
					t.Errorf("unexpected runtime URL %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer upstream.Close()
			ts, pool, seed := newTestServer(t, engine.RuntimeConfig{KnowledgeURL: upstream.URL, ConnectorURL: upstream.URL, GovernanceURL: upstream.URL, ControlToken: "token", IdentitySecret: strings.Repeat("s", 32)})
			seed("p", map[string]string{"author": "owner", "reviewer": "editor"})
			params := map[string]any{"approverUsers": []string{"reviewer"}, "assigneeWorkerId": "agent:worker", "intent": "review case"}
			if template == "parallel-review-write" {
				params = map[string]any{"approverUsers": []string{"reviewer"}, "leftQuery": "policy A", "rightQuery": "policy B", "connectorId": "business", "operation": "write"}
			}
			raw, _ := json.Marshal(map[string]any{"templateId": template, "name": template, "parameters": params})
			headers := auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"})
			response, body := do(t, "POST", ts.URL+"/v1/projects/p/flows/from-template", string(raw), headers)
			if response.StatusCode != 201 {
				t.Fatalf("template %d %s", response.StatusCode, body)
			}
			var candidate candidateResponse
			_ = json.Unmarshal([]byte(body), &candidate)
			st := store.New(pool)
			if _, err := st.Transition(context.Background(), candidate.Flow.ID, domain.EventSubmit); err != nil {
				t.Fatal(err)
			}
			if _, err := st.Review(context.Background(), candidate.Flow.ID, "reviewer", true, ""); err != nil {
				t.Fatal(err)
			}
			response, body = do(t, "POST", ts.URL+"/v1/flows/"+candidate.Flow.ID+"/run", `{"input":{"ticket":"original-input"}}`, headers)
			if response.StatusCode != 202 || writes.Load() != 0 || delegations.Load() != 0 {
				t.Fatalf("effect preceded human review %d %s", response.StatusCode, body)
			}
			path := fmt.Sprintf("%s/v1/flows/%s/runs/%s", ts.URL, candidate.Flow.ID, response.Header.Get("X-Lumo-Flow-Run"))
			response, body = do(t, "POST", path+"/nodes/review/decision", `{"attempt":1,"decision":"approve"}`, auth("reviewer", "r1", nil))
			if response.StatusCode != 200 {
				t.Fatalf("human decision %d %s", response.StatusCode, body)
			}
			expected := []int{200}
			if template == "parallel-review-write" {
				expected = []int{202, 200}
			}
			for _, want := range expected {
				response, body = do(t, "POST", path+"/resume", `{}`, headers)
				if response.StatusCode != want {
					t.Fatalf("template runtime %d %s", response.StatusCode, body)
				}
			}
			if template == "parallel-review-write" && (queries.Load() != 2 || writes.Load() != 2) {
				t.Fatalf("branch replay queries=%d writes=%d", queries.Load(), writes.Load())
			}
			if template != "parallel-review-write" && delegations.Load() != 1 {
				t.Fatal("delegation not executed once")
			}
		})
	}
}
