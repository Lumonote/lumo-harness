package engine

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestCIContextUsesReviewedReadAndBlocksStaleOrForgedEvidence(t *testing.T) {
	sha := strings.Repeat("a", 40)
	for _, mode := range []string{"valid", "stale", "write", "version", "forged", "logs-missing"} {
		t.Run(mode, func(t *testing.T) {
			config := triggerConfig(completedTrigger, nil)
			config.ConnectorURL = "https://connector.invalid"
			calls := 0
			sent := false
			config.Client.Transport = triggerTransport(func(req *http.Request) (*http.Response, error) {
				calls++
				if req.URL.Host == "agent.invalid" {
					sent = true
					var body map[string]any
					json.NewDecoder(req.Body).Decode(&body)
					if body["ci"].(map[string]any)["head_sha"] != sha {
						t.Fatal(body)
					}
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(completedTrigger))}, nil
				}
				var body any
				if req.Method == "GET" {
					version := 1
					if mode == "version" {
						version = 2
					}
					body = map[string]any{"connectors": []any{map[string]any{"id": "github", "version": version, "enabled": true, "operations": []any{map[string]any{"name": "get_ci_context", "method": "GET", "write": mode == "write"}}}}}
				} else {
					var invocation map[string]any
					json.NewDecoder(req.Body).Decode(&invocation)
					if invocation["expectedConnectorVersion"] != float64(1) || invocation["operation"] != "get_ci_context" {
						t.Fatal(invocation)
					}
					current := sha
					if mode == "stale" {
						current = strings.Repeat("b", 40)
					}
					effect := "read"
					if mode == "forged" {
						effect = "write"
					}
					logs := "failure detail"
					if mode == "logs-missing" {
						logs = ""
					}
					body = map[string]any{"status": 200, "operationContract": map[string]any{"connectorId": "github", "operation": "get_ci_context", "connectorVersion": 1, "effect": effect}, "body": map[string]any{"repository": "owner/repo", "run_id": "workflow:123", "head_sha": sha, "current_head_sha": current, "jobs": []any{map[string]any{"id": "j1", "name": "test", "conclusion": "failure", "logs": logs, "steps": []any{map[string]any{"name": "test", "number": 1, "conclusion": "failure"}}}}}}
				}
				raw, _ := json.Marshal(body)
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(raw)))}, nil
			})
			node := triggerNode("agent.ci-repair")
			node.Config["ciContext"] = map[string]any{"connectorId": "github", "operation": "get_ci_context", "connectorVersion": 1, "repository": "owner/repo"}
			_, err := config.triggerAgent(WithExecutionKey(context.Background(), "key"), testIdentity(), node, map[string]any{"event_id": "event1", "run_id": "workflow:123", "session_ref": "session1", "text": "failed", "ci": map[string]any{"repository": "owner/repo", "run_id": "workflow:123", "head_sha": sha}})
			if mode == "valid" {
				if err != nil || !sent || calls != 3 {
					t.Fatalf("%v %d %v", err, calls, sent)
				}
			} else if err == nil || sent {
				t.Fatalf("unsafe dispatch %v %v", err, sent)
			}
		})
	}
}
