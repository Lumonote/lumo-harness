package engine

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/observability"
)

type investigationTransport func(*http.Request) (*http.Response, error)

func (f investigationTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestInspectConnectorEffectBindsFrozenReceiptAndIdentity(t *testing.T) {
	for _, scenario := range []string{"success", "mismatch", "missing", "invalid-action", "no-identity"} {
		t.Run(scenario, func(t *testing.T) {
			calls := 0
			client := &http.Client{Transport: investigationTransport(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Header.Get("X-Lumo-Realm") != "realm" || r.Header.Get("X-Lumo-User") != "executor" || r.Header.Get("X-Lumo-Project") != "project" {
					t.Fatalf("wrong scope: %v", r.Header)
				}
				if r.URL.Path != "/executions/frozen" && r.URL.Path != "/executions/frozen/investigate" {
					t.Fatalf("caller chose receipt: %s", r.URL)
				}
				if calls == 2 {
					if r.Method != "POST" {
						t.Fatalf("method %s", r.Method)
					}
					data, _ := io.ReadAll(r.Body)
					if string(data) != `{"outcome":"inconclusive","evidence":"audit","note":"needs review"}` {
						t.Fatalf("payload %s", data)
					}
				}
				connector := "connector"
				if scenario == "mismatch" {
					connector = "other"
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"id":"frozen","connectorId":"` + connector + `","state":"unknown","investigations":[]}`)), Header: http.Header{}}, nil
			})}
			engine := New(RuntimeConfig{ConnectorURL: "http://connector.test", Client: client})
			ctx := WithIdentity(context.Background(), observability.Identity{Realm: "realm", UserID: "executor", ProjectID: "project", Roles: []string{"editor"}})
			if scenario == "no-identity" {
				ctx = context.Background()
			}
			node := domain.FlowNode{ID: "write", Operator: "connector.invoke", Config: map[string]any{"connectorId": "connector"}}
			prior := json.RawMessage(`{"execution":{"id":"frozen"}}`)
			if scenario == "missing" {
				prior = json.RawMessage(`{}`)
			}
			action := "investigate"
			if scenario == "invalid-action" {
				action = "replay"
			}
			result, err := engine.InspectConnectorEffect(ctx, node, prior, action, json.RawMessage(`{"outcome":"inconclusive","evidence":"audit","note":"needs review"}`))
			if scenario == "success" {
				if err != nil || calls != 2 || len(result) == 0 {
					t.Fatalf("inspect: %s %d %v", result, calls, err)
				}
			} else if err == nil || calls > 1 {
				t.Fatalf("unsafe investigation %d %v", calls, err)
			}
		})
	}
}
