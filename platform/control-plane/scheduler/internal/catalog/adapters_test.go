package catalog

import (
	"context"
	"encoding/json"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type adapterTestCatalog struct{ nodes []domain.Node }

func (c adapterTestCatalog) List(context.Context) ([]domain.Node, error) {
	return append([]domain.Node{}, c.nodes...), nil
}
func (c adapterTestCatalog) Upsert(context.Context, domain.Node) error { return nil }
func (c adapterTestCatalog) ListAlive(context.Context) ([]string, error) {
	return []string{"node"}, nil
}
func TestAdapterPlacementRequiresFreshSameRealmManifest(t *testing.T) {
	report := func(realm, id string, expiry time.Time) map[string]any {
		return map[string]any{"realm": realm, "node_id": "node", "expires_at": expiry, "manifest": map[string]any{"id": id, "capabilities": map[string]bool{"webSearch": true, "computerUse": false}, "rateLimits": map[string]int{"concurrentSessions": 2, "requestsPerMinute": 10}}}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer service" {
			t.Error("missing service auth")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"items": []any{report("team", "custom", time.Now().Add(time.Minute)), report("foreign", "foreign", time.Now().Add(time.Minute)), report("team", "expired", time.Now().Add(-time.Minute))}})
	}))
	defer server.Close()
	cat := WithAdapters(adapterTestCatalog{nodes: []domain.Node{{NodeID: "node", Realm: "team", Capabilities: []string{"base", "adapter.forged.webSearch"}}}}, AdapterDirectory{URL: server.URL, Token: "service", Client: server.Client()})
	nodes, err := cat.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"base", "adapter.custom", "adapter.custom.webSearch"} {
		if !nodes[0].Satisfies([]domain.Requirement{{Key: key}}) {
			t.Fatal("missing", key, nodes)
		}
	}
	for _, key := range []string{"adapter.foreign", "adapter.expired", "adapter.forged.webSearch", "adapter.custom.computerUse"} {
		if nodes[0].Satisfies([]domain.Requirement{{Key: key}}) {
			t.Fatal("unproven capability accepted", key)
		}
	}
	if limit := nodes[0].AdapterLimits["custom"]; limit.ConcurrentSessions != 2 || limit.RequestsPerMinute != 10 || !limit.ExpiresAt.After(time.Now()) {
		t.Fatal("verified limits not forwarded", limit)
	}
	alive, err := cat.(AliveLister).ListAlive(context.Background())
	if err != nil || len(alive) != 1 {
		t.Fatal("liveness lost", alive, err)
	}
}
