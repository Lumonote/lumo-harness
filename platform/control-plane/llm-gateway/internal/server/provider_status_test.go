package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/llm-gateway/internal/gateway"
	"github.com/lumo-harness/platform/llm-gateway/internal/store"
	"github.com/lumo-harness/platform/observability"
)

type statusRegistry struct{ fakeRegistry }

func (*statusRegistry) ProviderAccount(context.Context, string) (*store.Provider, error) {
	return &store.Provider{Model: "model", UpstreamBaseURL: "https://private-provider.test", APIKey: "private-account-secret"}, nil
}
func TestProviderStatusIsAuthenticatedAndRedacted(t *testing.T) {
	srv := &Server{providers: &statusRegistry{}, gw: gateway.New(nil, nil)}
	mux := http.NewServeMux()
	srv.Register(mux)
	handler := observability.RequireControlPlaneToken("service")(mux)
	for _, token := range []string{"", "Bearer wrong", "Bearer service"} {
		req := httptest.NewRequest(http.MethodGet, "/v1/provider-status/model", nil)
		req.Header.Set("Authorization", token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if token != "Bearer service" {
			if w.Code != 401 {
				t.Fatal(w.Code)
			}
			continue
		}
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"cooling_down":false`) {
			t.Fatal(w.Code, w.Body.String())
		}
		for _, secret := range []string{"private-provider", "private-account", "account_key", "apiKey"} {
			if strings.Contains(w.Body.String(), secret) {
				t.Fatal("status leaks internal identity")
			}
		}
	}
}
