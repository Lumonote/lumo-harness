package integration_test

import (
	"context"
	"testing"
	"time"

	"github.com/lumo-harness/platform/registry/internal/adapters"
)

func TestAdapterReportsAreRealmScopedAndUseServerExpiry(t *testing.T) {
	s, _ := newStore(t, nil)
	ctx := context.Background()
	r := adapters.Registration{Realm: "team", NodeID: "node-a", ExpiresAt: time.Now().Add(24 * time.Hour), Manifest: adapters.Manifest{ID: "custom", Version: "1", Protocol: "acp", ACPVersions: []int{1}, Capabilities: map[string]bool{"codeEdit": true}}}
	stored, err := s.UpsertAdapter(ctx, r)
	if err != nil {
		t.Fatal(err)
	}
	if ttl := time.Until(stored.ExpiresAt); ttl < 4*time.Minute || ttl > 5*time.Minute {
		t.Fatalf("server TTL = %s", ttl)
	}
	r.Manifest.Capabilities = map[string]bool{"webSearch": true}
	if _, err := s.UpsertAdapter(ctx, r); err != nil {
		t.Fatal(err)
	}
	rows, err := s.Adapters(ctx, "team")
	if err != nil || len(rows) != 1 || !rows[0].Manifest.Capabilities["webSearch"] || rows[0].Manifest.Capabilities["codeEdit"] {
		t.Fatalf("updated rows = %#v, err = %v", rows, err)
	}
	rows, err = s.Adapters(ctx, "other")
	if err != nil || len(rows) != 0 {
		t.Fatalf("other realm rows = %#v, err = %v", rows, err)
	}
}
