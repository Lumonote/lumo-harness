package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/observability"
)

type businessRoundTripper func(*http.Request) (*http.Response, error)

func (f businessRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type businessRecorder struct {
	rows map[string]engine.NodeSnapshot
}

func (r *businessRecorder) Snapshot(context.Context) (map[string]engine.NodeSnapshot, error) {
	return r.rows, nil
}
func (r *businessRecorder) Started(context.Context, domain.FlowNode) error { return nil }
func (r *businessRecorder) Finished(_ context.Context, node domain.FlowNode, output any, failure error) error {
	raw, err := json.Marshal(output)
	if err != nil {
		return err
	}
	status := "succeeded"
	if errors.Is(failure, engine.ErrWaiting) {
		status = "waiting"
	} else if failure != nil {
		status = "failed"
	}
	r.rows[node.ID] = engine.NodeSnapshot{Status: status, Output: raw, Attempt: 1}
	return nil
}
func businessSchema() map[string]any {
	return map[string]any{"type": "object", "properties": map[string]any{"title": map[string]any{"type": "string"}, "content": map[string]any{"type": "string"}}, "required": []any{"content"}, "additionalProperties": false}
}

func TestBusinessScenarioRunsUseReviewedConnectorPayload(t *testing.T) {
	for _, id := range []string{"weekly-report", "knowledge-update"} {
		t.Run(id, func(t *testing.T) {
			var reads, summaries, writes int
			params := map[string]any{"sourceQuery": "项目资料", "reportGoal": "进展与风险", "model": "weekly-model", "connectorId": "docs", "operation": "save", "pathParams": map[string]any{"folder": "team"}, "outputSchema": businessSchema(), "approverUsers": []any{"reviewer"}}
			def, err := businessTemplateDefinition(id, "project", params)
			if err != nil {
				t.Fatal(err)
			}
			if err = validateDraftTargets(&def, "project", "author"); err != nil {
				t.Fatal(err)
			}
			rt := businessRoundTripper(func(req *http.Request) (*http.Response, error) {
				if req.Header.Get("X-Lumo-User") != "author" || req.Header.Get("X-Lumo-Project") != "project" {
					t.Error("lost caller identity")
				}
				var payload map[string]any
				if err := json.NewDecoder(req.Body).Decode(&payload); err != nil {
					return nil, err
				}
				body := "{}"
				switch req.URL.Path {
				case "/seam/knowledge/query":
					reads++
					body = "{\"ok\":true,\"value\":{\"source\":\"known-doc-v3\",\"text\":\"verified progress\"}}"
				case "/v1/chat/completions":
					summaries++
					messages := payload["messages"].([]any)
					if len(messages) != 2 || messages[0].(map[string]any)["role"] != "system" || !strings.Contains(messages[0].(map[string]any)["content"].(string), "进展与风险") || !strings.Contains(messages[1].(map[string]any)["content"].(string), "known-doc-v3") {
						t.Errorf("summary lost instruction or dynamic evidence: %v", payload)
					}
					for _, key := range []string{"instruction", "sources", "request"} {
						if _, ok := payload[key]; ok {
							t.Errorf("internal field %s sent as gateway option", key)
						}
					}
					body = "{\"choices\":[{\"message\":{\"content\":\"draft report\"}}]}"
				case "/connectors/docs/invoke":
					writes++
					if payload["operation"] != "save" || payload["pathParams"].(map[string]any)["folder"] != "team" || payload["body"].(map[string]any)["content"] != "reviewed final report" || len(payload["body"].(map[string]any)) != 2 {
						t.Errorf("wrong reviewed destination or payload: %v", payload)
					}
					if !strings.HasPrefix(payload["idempotencyKey"].(string), "flow-") {
						t.Error("missing durable operation key")
					}
					body = "{\"status\":200,\"execution\":{\"id\":\"saved\",\"state\":\"completed\"}}"
				default:
					t.Errorf("unexpected operation %s", req.URL.Path)
				}
				return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body)), Request: req}, nil
			})
			eng := engine.New(engine.RuntimeConfig{KnowledgeURL: "https://fixture.invalid", LLMURL: "https://fixture.invalid", ConnectorURL: "https://fixture.invalid", ControlToken: "token", IdentitySecret: strings.Repeat("s", 32), Client: &http.Client{Transport: rt}})
			preview := eng.PreviewDefinition(&def, nil, false)
			if !preview.Valid || preview.EffectsDispatched {
				t.Fatalf("invalid preview: %+v", preview)
			}
			ctx := engine.WithExecutionKey(engine.WithIdentity(context.Background(), observability.Identity{Realm: "realm", UserID: "author", ProjectID: "project", Roles: []string{"editor"}}), "run-key")
			recorder := &businessRecorder{rows: map[string]engine.NodeSnapshot{}}
			if _, err = eng.RunWithRecorder(ctx, &def, map[string]any{"period": "this week"}, recorder); !errors.Is(err, engine.ErrWaiting) {
				t.Fatalf("must wait for independent review: %v", err)
			}
			if writes != 0 || reads != 1 || (id == "weekly-report" && summaries != 1) {
				t.Fatalf("dispatched before review: reads=%d summaries=%d writes=%d", reads, summaries, writes)
			}
			var reviewInput map[string]any
			_ = json.Unmarshal(recorder.rows["prepare"].Output, &reviewInput)
			if reviewInput["sources"].(map[string]any)["source"] != "known-doc-v3" || id == "weekly-report" && reviewInput["draft"] != "draft report" {
				t.Fatalf("review lacks source or draft: %v", reviewInput)
			}
			reviewed, _ := json.Marshal(map[string]any{"title": "confirmed", "content": "reviewed final report"})
			recorder.rows["prepare"] = engine.NodeSnapshot{Status: "succeeded", Output: reviewed, Attempt: 1}
			if _, err = eng.RunWithRecorder(ctx, &def, map[string]any{"period": "this week"}, recorder); !errors.Is(err, engine.ErrWaiting) {
				t.Fatalf("must wait for explicit approval of completed business fields: %v", err)
			}
			if writes != 0 || recorder.rows["review"].Status != "waiting" {
				t.Fatal("business fields saved before approval")
			}
			recorder.rows["review"] = engine.NodeSnapshot{Status: "succeeded", Output: reviewed, Attempt: 1}
			if _, err = eng.RunWithRecorder(ctx, &def, map[string]any{"period": "this week"}, recorder); err != nil {
				t.Fatal(err)
			}
			if writes != 1 || reads != 1 || id == "weekly-report" && summaries != 1 {
				t.Fatalf("resume replayed earlier work reads=%d summaries=%d writes=%d", reads, summaries, writes)
			}
		})
	}
}

func TestBusinessScenarioRequiresUsableDestinationContract(t *testing.T) {
	for _, schema := range []any{nil, map[string]any{"type": "array"}, map[string]any{"type": "object"}} {
		if _, err := businessTemplateDefinition("weekly-report", "p", map[string]any{"outputSchema": schema}); err == nil {
			t.Fatal("missing business fields accepted")
		}
	}
}

func TestCustomerRoutingKeepsReviewedProjectTargetAndOriginalRequest(t *testing.T) {
	params := map[string]any{"assigneeWorkerId": "agent:sales", "intent": "follow up on the customer request", "approverUsers": []any{"reviewer"}}
	def, err := businessTemplateDefinition("customer-routing", "p", params)
	if err != nil {
		t.Fatal(err)
	}
	if err = domain.ValidateDefinition(&def); err != nil {
		t.Fatal(err)
	}
	if err = validateDraftTargets(&def, "p", "author"); err != nil {
		t.Fatal(err)
	}
	if def.Nodes[0].Operator != "human.approval" || def.Nodes[1].Config["projectId"] != "p" || def.Nodes[1].Config["assigneeWorkerId"] != "agent:sales" || def.Nodes[1].InputMapping["input"].Source != "input" {
		t.Fatalf("lost task contract: %+v", def)
	}
	params["approverUsers"] = []any{"author"}
	def, _ = businessTemplateDefinition("customer-routing", "p", params)
	if err = validateDraftTargets(&def, "p", "author"); err == nil {
		t.Fatal("author allowed to self-approve")
	}
}
