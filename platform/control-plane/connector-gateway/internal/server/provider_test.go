package server_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/effects"
	"github.com/lumo-harness/platform/connector-gateway/internal/ratelimit"
)

func TestProviderIdempotencyAndQueryRecoverLostResponseWithoutRepeatingWrite(t *testing.T) {
	var mu sync.Mutex
	writes, queries := 0, 0
	providerKey := ""
	found := false
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method == "POST" {
			writes++
			providerKey = r.Header.Get("Idempotency-Key")
			conn, _, _ := w.(http.Hijacker).Hijack()
			_ = conn.Close()
			return
		}
		queries++
		if r.URL.Query().Get("request_key") != providerKey || providerKey == "" {
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if !found {
			w.WriteHeader(404)
			_, _ = io.WriteString(w, `{}`)
			return
		}
		_, _ = io.WriteString(w, `{"resource":{"id":"external-123"}}`)
	}))
	defer up.Close()
	ts, _, reg := setup(t, up.URL, domain.WebEgress{}, ratelimit.New(&fakeScripter{allow: 99}))
	conn := domain.Connector{ID: "provider", Realm: "r1", Name: "Provider", Protocol: domain.ProtocolREST, BaseURL: up.URL, Auth: domain.Auth{Kind: domain.AuthNone}, Roles: []string{"operator"}, Enabled: true, Egress: domain.Egress{AllowPrivateNetwork: true}, Operations: map[string]domain.Operation{
		"create": {Name: "create", Method: "POST", Path: "/create", Write: true, Idempotency: &domain.ProviderIdempotency{Header: "Idempotency-Key", RetentionSeconds: 86400}, ResultQuery: &domain.ResultQuery{Operation: "find", KeyParameter: "request_key", ResourceIDPointer: "/resource/id"}},
		"find":   {Name: "find", Method: "GET", Path: "/find", AllowedQuery: []string{"request_key"}},
	}}
	if err := registerActive(context.Background(), reg, conn); err != nil {
		t.Fatal(err)
	}
	if res, b := post(t, ts, "/connectors/provider/invoke", `{"operation":"create"}`, idHeaders()); res.StatusCode != 400 {
		t.Fatal(res.StatusCode, b)
	}
	request := `{"operation":"create","idempotencyKey":"business-private-key","body":{"title":"issue"}}`
	res, b := post(t, ts, "/connectors/provider/invoke", request, idHeaders())
	var original struct {
		Execution domain.ExecutionRef `json:"execution"`
	}
	_ = json.Unmarshal([]byte(b), &original)
	if res.StatusCode != 409 || original.Execution.ID == "" {
		t.Fatal(res.StatusCode, b)
	}
	mu.Lock()
	key := providerKey
	mu.Unlock()
	if len(key) != 64 || strings.Contains(key, "business-private") {
		t.Fatal("unscoped provider key", key)
	}
	for i := 0; i < 2; i++ {
		if res, _ := post(t, ts, "/connectors/provider/invoke", request, idHeaders()); res.StatusCode != 409 {
			t.Fatal(res.StatusCode)
		}
	}
	res, b = post(t, ts, "/executions/"+original.Execution.ID+"/query", `{}`, idHeaders())
	var rec effects.Record
	if res.StatusCode != 200 || json.Unmarshal([]byte(b), &rec) != nil || rec.Resolution != "inconclusive" || rec.State != "unknown" {
		t.Fatal(res.StatusCode, b)
	}
	mu.Lock()
	found = true
	mu.Unlock()
	res, b = post(t, ts, "/executions/"+original.Execution.ID+"/query", `{}`, idHeaders())
	if res.StatusCode != 200 || json.Unmarshal([]byte(b), &rec) != nil || rec.Resolution != "effect_confirmed" || rec.ResourceID != "external-123" || rec.State != "unknown" {
		t.Fatal(res.StatusCode, b)
	}
	mu.Lock()
	defer mu.Unlock()
	if writes != 1 || queries != 2 {
		t.Fatal("query retried original write", writes, queries)
	}
}
