package server

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/lumo-harness/platform/llm-gateway/internal/store"
)

// These routes remain behind main's RequireControlPlaneToken middleware; a
// second explicit admin claim prevents a normal service caller from reconciling.
func admin(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("X-Lumo-Role") != "admin" || r.Header.Get("X-Lumo-User") == "" {
		writeErr(w, 403, "admin_required", "control-plane administrator required")
		return false
	}
	return true
}
func (s *Server) pendingIntents(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) {
		return
	}
	rows, err := s.store.PendingIntents(r.Context())
	if err != nil {
		writeErr(w, 500, "internal", "pending intents unavailable")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(rows)
}
func (s *Server) reconcileIntent(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) {
		return
	}
	var body struct {
		Usage struct {
			State             string   `json:"state"`
			InputTokens       *int64   `json:"inputTokens"`
			OutputTokens      *int64   `json:"outputTokens"`
			ActualModel       string   `json:"actualModel"`
			UpstreamRequestID string   `json:"upstreamRequestId"`
			RateIn            *float64 `json:"rateIn"`
			RateOut           *float64 `json:"rateOut"`
		} `json:"usage"`
		Evidence string `json:"evidence"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&body) != nil || decoder.Decode(new(any)) != io.EOF || strings.TrimSpace(body.Evidence) == "" || body.Usage.State != "known" || body.Usage.InputTokens == nil || body.Usage.OutputTokens == nil {
		writeErr(w, 400, "invalid_reconciliation", "known usage and evidence required")
		return
	}
	usage := store.Observation{State: body.Usage.State, InputTokens: *body.Usage.InputTokens, OutputTokens: *body.Usage.OutputTokens, ActualModel: body.Usage.ActualModel, UpstreamRequestID: body.Usage.UpstreamRequestID, RateIn: body.Usage.RateIn, RateOut: body.Usage.RateOut}
	changed, err := s.store.SettleIntent(r.Context(), r.PathValue("id"), &usage, r.Header.Get("X-Lumo-User"), body.Evidence)
	if err != nil {
		writeErr(w, 409, "reconciliation_failed", err.Error())
		return
	}
	json.NewEncoder(w).Encode(map[string]bool{"settled": changed})
}
func (s *Server) putDeployment(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) {
		return
	}
	var input struct {
		store.Deployment
		APIKey *string `json:"apiKey"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
		writeErr(w, 400, "invalid_deployment", "invalid deployment body")
		return
	}
	input.ID = r.PathValue("id")
	if err := s.store.PutDeployment(r.Context(), input.Deployment, input.APIKey); err != nil {
		writeErr(w, 400, "invalid_deployment", err.Error())
		return
	}
	w.WriteHeader(204)
}

func (s *Server) listDeployments(w http.ResponseWriter, r *http.Request) {
	if !admin(w, r) {
		return
	}
	rows, err := s.store.AllDeployments(r.Context())
	if err != nil {
		writeErr(w, 500, "internal", "deployment lookup failed")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(rows)
}
