package engine

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
)

func controlDefinition(t *testing.T, raw string) *domain.Definition {
	t.Helper()
	var d domain.Definition
	if err := json.Unmarshal([]byte(raw), &d); err != nil {
		t.Fatal(err)
	}
	return &d
}
func TestControlConditionMapsOnlySelectedBranchAndJoins(t *testing.T) {
	e := New()
	var forbidden atomic.Int32
	e.Register("forbidden", func(context.Context, any) (any, error) { forbidden.Add(1); return "bad", nil })
	d := controlDefinition(t, `{"nodes":[{"id":"test","operator":"condition","config":{"path":"/approved","equals":true}},{"id":"yes","operator":"identity","inputMapping":{"value":{"source":"input","path":"/value"}}},{"id":"no","operator":"forbidden"},{"id":"join","operator":"join"}],"edges":[{"from":"test","to":"yes","when":true},{"from":"test","to":"no","when":false},{"from":"yes","to":"join"},{"from":"no","to":"join"}]}`)
	result, err := e.Run(context.Background(), d, map[string]any{"approved": true, "value": "selected"})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(result.Outputs["join"])
	if forbidden.Load() != 0 || !strings.Contains(string(raw), "selected") {
		t.Fatalf("calls=%d result=%s", forbidden.Load(), raw)
	}
}
func TestControlExplicitParallelismActuallyOverlapsReadyNodes(t *testing.T) {
	e := New()
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	e.Register("read", func(ctx context.Context, _ any) (any, error) {
		entered <- struct{}{}
		select {
		case <-release:
			return true, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	d := controlDefinition(t, `{"parallelism":2,"nodes":[{"id":"a","operator":"read"},{"id":"b","operator":"read"},{"id":"j","operator":"join"}],"edges":[{"from":"a","to":"j"},{"from":"b","to":"j"}]}`)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := e.Run(ctx, d, nil); done <- err }()
	for i := 0; i < 2; i++ {
		select {
		case <-entered:
		case <-ctx.Done():
			close(release)
			t.Fatal("ready nodes did not overlap")
		}
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
func TestControlHumanWaitRequiresDurability(t *testing.T) {
	d := controlDefinition(t, `{"nodes":[{"id":"approve","operator":"human.approval","config":{"title":"Approve write","approverUsers":["reviewer"]}}],"edges":[]}`)
	if err := New().Validate(d); err != nil {
		t.Fatal(err)
	}
	if _, err := New().Run(context.Background(), d, nil); err == nil || !strings.Contains(err.Error(), "durable") {
		t.Fatalf("wait ran without durable store: %v", err)
	}
}

func TestControlSubflowPreservesNestedInputAndOutputSchema(t *testing.T) {
	d := controlDefinition(t, `{"nodes":[{"id":"nested","operator":"subflow","inputMapping":{"payload":{"source":"input","path":"/seed"}},"subflow":{"nodes":[{"id":"input","operator":"echo"},{"id":"use","operator":"echo","inputMapping":{"value":{"source":"input","path":"/payload"}},"outputSchema":{"type":"object","properties":{"value":{"type":"string"}},"required":["value"],"additionalProperties":false}}],"edges":[{"from":"input","to":"use"}]}}],"edges":[]}`)
	result, err := New().Run(context.Background(), d, map[string]any{"seed": "original"})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(result.Outputs["nested"])
	if string(raw) != `{"value":"original"}` {
		t.Fatalf("subflow input scope: %s", raw)
	}
}
func TestControlRejectsUnsafeDefinitions(t *testing.T) {
	for _, raw := range []string{
		`{"nodes":[{"id":"x::y","operator":"echo"}],"edges":[]}`,
		`{"nodes":[{"id":"a","operator":"echo"},{"id":"b","operator":"echo"}],"edges":[{"from":"a","to":"b"},{"from":"b","to":"a"}]}`,
		`{"nodes":[{"id":"a","operator":"echo"},{"id":"b","operator":"echo","inputMapping":{"x":{"source":"a"}}}],"edges":[]}`,
		`{"nodes":[{"id":"a","operator":"delegation.create","retry":{"maxAttempts":2}}],"edges":[]}`,
		`{"nodes":[{"id":"a","operator":"echo","inputSchema":{"type":"object","$ref":"http://evil"}}],"edges":[]}`,
		`{"nodes":[{"id":"a","operator":"echo"},{"id":"b","operator":"echo"}],"edges":[{"from":"a","to":"b","when":true}]}`,
		`{"nodes":[{"id":"undo","operator":"connector.compensate","config":{"connectorId":"c","operation":"undo","sourceNode":"x"}}],"edges":[]}`,
	} {
		d := controlDefinition(t, raw)
		if err := New().Validate(d); err == nil {
			t.Fatalf("unsafe accepted: %s", raw)
		}
	}
}
func TestControlSchemaAndTimeoutPreventDownstreamEffects(t *testing.T) {
	for _, mode := range []string{"schema", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			e := New()
			var calls atomic.Int32
			e.Register("effect", func(context.Context, any) (any, error) { calls.Add(1); return nil, nil })
			e.Register("wait", func(ctx context.Context, _ any) (any, error) { <-ctx.Done(); return "late", nil })
			var raw string
			if mode == "schema" {
				raw = `{"nodes":[{"id":"a","operator":"echo","inputSchema":{"type":"string"}},{"id":"b","operator":"effect"}],"edges":[{"from":"a","to":"b"}]}`
			} else {
				raw = `{"nodes":[{"id":"a","operator":"wait","timeoutMs":1},{"id":"b","operator":"effect"}],"edges":[{"from":"a","to":"b"}]}`
			}
			if _, err := e.Run(context.Background(), controlDefinition(t, raw), 23); err == nil || calls.Load() != 0 {
				t.Fatalf("bad node passed downstream: %v calls=%d", err, calls.Load())
			}
		})
	}
}

func TestControlDataEdgeCannotBypassUnselectedControlEdge(t *testing.T) {
	e := New()
	var calls atomic.Int32
	e.Register("effect", func(context.Context, any) (any, error) { calls.Add(1); return nil, nil })
	d := controlDefinition(t, `{"nodes":[{"id":"condition","operator":"condition","config":{"path":"/allow","equals":true}},{"id":"data","operator":"echo"},{"id":"effect","operator":"effect"}],"edges":[{"from":"condition","to":"effect","when":true},{"from":"data","to":"effect"}]}`)
	if _, err := e.Run(context.Background(), d, map[string]any{"allow": false}); err != nil || calls.Load() != 0 {
		t.Fatalf("unselected branch bypassed via data edge: %v calls=%d", err, calls.Load())
	}
}
