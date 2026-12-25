package engine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
)

type triggerTransport func(*http.Request) (*http.Response, error)

func (f triggerTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func triggerConfig(reply string, inspect func(*http.Request)) RuntimeConfig {
	return RuntimeConfig{AgentTeamsURL: "http://agent.invalid", ControlToken: "secret", Client: &http.Client{Transport: triggerTransport(func(req *http.Request) (*http.Response, error) {
		if inspect != nil {
			inspect(req)
		}
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(reply))}, nil
	})}}
}
func triggerNode(operator string) domain.FlowNode {
	return domain.FlowNode{ID: "n1", Operator: operator, Config: map[string]any{"bindingId": "reviewed", "projectId": "p1"}}
}

const completedTrigger = `{"event_id":"event1","session_ref":"session1","state":"completed","attempt":1,"run_id":"run1","summary":"done"}`

func TestAgentTriggerPreservesReviewedAuthorityAndReturnsOnlyConfirmedReceipt(t *testing.T) {
	var seen map[string]any
	config := triggerConfig(completedTrigger, func(req *http.Request) {
		if req.URL.Path != "/lumo/runtime/automation-triggers" || req.Header.Get("Authorization") != "Bearer secret" || req.Header.Get("X-Lumo-User") != "u1" || req.Header.Get("X-Lumo-Realm") != "r1" || req.Header.Get("X-Lumo-Project") != "p1" {
			t.Fatal("wrong runtime authority")
		}
		if err := json.NewDecoder(req.Body).Decode(&seen); err != nil {
			t.Fatal(err)
		}
	})
	input := map[string]any{"data": map[string]any{"event_id": "event1", "text": "CI logs", "run_id": "ci1", "session_ref": "session1", "binding_id": "attacker", "projectId": "attacker", "user_id": "attacker", "tool": "shell"}}
	result, err := config.triggerAgent(WithExecutionKey(context.Background(), "durable"), testIdentity(), triggerNode("agent.ci-repair"), input)
	if err != nil {
		t.Fatal(err)
	}
	if result.(map[string]any)["state"] != "completed" || seen["binding_id"] != "reviewed" || seen["kind"] != "ci-failure" || seen["user_id"] != nil || seen["tool"] != nil {
		t.Fatalf("unexpected result/body: %v %v", result, seen)
	}
}
func TestAgentTriggerRejectsUntrustworthyReceipts(t *testing.T) {
	cases := []string{
		strings.Replace(completedTrigger, `"session1"`, `null`, 1), strings.Replace(completedTrigger, `"session1"`, `[]`, 1), strings.Replace(completedTrigger, `"session1"`, `"other"`, 1),
		strings.Replace(completedTrigger, `"event1"`, `"other"`, 1), strings.Replace(completedTrigger, `"attempt":1`, `"attempt":1.5`, 1), strings.Replace(completedTrigger, `"attempt":1`, `"attempt":-1`, 1), strings.Replace(completedTrigger, `"summary":"done"`, `"summary":null`, 1), strings.Replace(completedTrigger, `"run_id":"run1"`, `"run_id":null`, 1), strings.Replace(completedTrigger, `"completed"`, `"uncertain"`, 1), strings.Replace(completedTrigger, `"completed"`, `"ci-passed"`, 1), `{}`, completedTrigger + ` {}`, strings.Repeat(" ", 128<<10+1),
	}
	for _, reply := range cases {
		_, err := triggerConfig(reply, nil).triggerAgent(WithExecutionKey(context.Background(), "durable"), testIdentity(), triggerNode("agent.trigger"), map[string]any{"event_id": "event1", "text": "hello", "session_ref": "session1"})
		if !errors.Is(err, ErrUnknown) {
			t.Fatalf("receipt must be unknown, got %v for %.150s", err, reply)
		}
	}
}
func TestAgentTriggerTimeoutAndCancellationRemainUnknown(t *testing.T) {
	config := triggerConfig("", nil)
	config.AgentTriggerTimeout = 15 * time.Millisecond
	config.Client.Transport = triggerTransport(func(req *http.Request) (*http.Response, error) {
		<-req.Context().Done()
		return nil, req.Context().Err()
	})
	started := time.Now()
	_, err := config.triggerAgent(WithExecutionKey(context.Background(), "durable"), testIdentity(), triggerNode("agent.trigger"), map[string]any{"text": "hi"})
	if !errors.Is(err, ErrUnknown) || time.Since(started) > time.Second {
		t.Fatalf("unbounded/unsafe timeout: %v", err)
	}
}
func TestAgentTriggerRejectsBadInputBeforeSending(t *testing.T) {
	calls := 0
	config := triggerConfig(completedTrigger, func(*http.Request) { calls++ })
	for _, input := range []any{nil, []any{}, map[string]any{"text": ""}, map[string]any{"text": "hi", "run_id": []string{"run"}}, map[string]any{"event_id": "bad id", "text": "hi"}} {
		if _, err := config.triggerAgent(WithExecutionKey(context.Background(), "durable"), testIdentity(), triggerNode("agent.ci-repair"), input); err == nil {
			t.Fatalf("accepted bad input: %v", input)
		}
	}
	if _, err := config.triggerAgent(context.Background(), testIdentity(), triggerNode("agent.trigger"), map[string]any{"text": "hi"}); err == nil {
		t.Fatal("missing durable scope accepted")
	}
	if calls != 0 {
		t.Fatal("bad input reached runtime")
	}
}

func TestAgentTriggerPreviewDeclaresExternalEffectWithoutDispatch(t *testing.T) {
	calls := 0
	config := triggerConfig(completedTrigger, func(*http.Request) { calls++ })
	engine := New(config)
	for _, operator := range []string{"agent.trigger", "agent.ci-repair", "agent.ci-result"} {
		definition := node(operator, map[string]any{"projectId": "p1", "bindingId": "reviewed"})
		preview := engine.PreviewDefinition(definition, map[string]any{"text": "hi"}, true)
		if !preview.Valid || len(preview.Nodes) != 1 {
			t.Fatalf("invalid preview: %+v", preview)
		}
		value := preview.Nodes[0]
		if value.Effect != "external" || value.RetrySafe || value.Cost != "variable" || value.Status != "blocked" || len(value.PermissionChecks) < 3 {
			t.Fatalf("missing Agent execution constraints: %+v", value)
		}
	}
	if calls != 0 {
		t.Fatal("preview dispatched an Agent")
	}
}
