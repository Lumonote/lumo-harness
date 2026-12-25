package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/lumo-harness/platform/llm-gateway/internal/domain"
	"github.com/lumo-harness/platform/llm-gateway/internal/gateway"
	"github.com/lumo-harness/platform/llm-gateway/internal/store"
)

type providerAccountReader interface {
	ProviderAccount(context.Context, string) (*store.Provider, error)
}

// Uses the production control-plane bearer middleware, like provider management.
// Only a caller-selected model and counters are returned; account identifiers,
// credentials, upstream addresses and internal key digests never cross this API.
func (s *Server) providerStatus(w http.ResponseWriter, r *http.Request) {
	model, ok := s.providerModel(w, r)
	if !ok {
		return
	}
	reader, ok := s.providers.(providerAccountReader)
	if !ok || s.gw == nil {
		writeErr(w, http.StatusServiceUnavailable, "capacity_unavailable", "共享容量状态不可用")
		return
	}
	account, err := reader.ProviderAccount(r.Context(), model)
	if errors.Is(err, domain.ErrProviderNotFound) {
		writeErr(w, http.StatusNotFound, "provider_not_found", model)
		return
	}
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "capacity_unavailable", "共享容量状态不可用")
		return
	}
	state, err := s.gw.ProviderStatus(r.Context(), gateway.Upstream{BaseURL: account.UpstreamBaseURL, APIKey: account.APIKey})
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "capacity_unavailable", "共享容量状态不可用")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"model": model, "cooling_down": time.Now().Before(state.RetryAt), "usage": state})
}
