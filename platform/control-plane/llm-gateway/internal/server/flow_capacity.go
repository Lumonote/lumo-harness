package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/lumo-harness/platform/llm-gateway/internal/gateway"
	"github.com/lumo-harness/platform/llm-gateway/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func WithFlowCapacity(policy observability.CapacityPolicy) Option {
	return func(s *Server) { s.capacity = policy }
}

// Only a bounded text answer is eligible. No tool, role impersonation,
// streaming, continuation, vendor extension or generated side effect.
func readOnlyAnswer(body []byte) bool {
	var input struct {
		Model    string `json:"model"`
		Stream   bool   `json:"stream"`
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
		MaxTokens     *int     `json:"max_tokens"`
		MaxCompletion *int     `json:"max_completion_tokens"`
		Temperature   *float64 `json:"temperature"`
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if !json.Valid(body) || dec.Decode(&input) != nil || input.Stream || input.Model == "" || len(input.Messages) == 0 || len(input.Messages) > 2 {
		return false
	}
	for i, m := range input.Messages {
		if m.Content == "" || (i == len(input.Messages)-1 && m.Role != "user") || (i < len(input.Messages)-1 && m.Role != "system") {
			return false
		}
	}
	return true
}

func (s *Server) flowAnswer(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<20))
	if err != nil {
		writeErr(w, 400, "invalid_body", "bounded text body required")
		return
	}
	claim, err := s.capacity.VerifyFlowAnswer(r, body)
	if err != nil {
		writeErr(w, 403, "flow_authorization_denied", "scheduled answer unavailable")
		return
	}
	if !readOnlyAnswer(body) {
		writeErr(w, 400, "not_read_only", "only text answers are eligible")
		return
	}
	// Rebuild all accounting fields from the signed service claim.
	id := claim.Identity
	r.Header = make(http.Header)
	for k, v := range map[string]string{"Realm": id.Realm, "Project": id.ProjectID, "User": id.UserID, "Role": id.Roles[0], "Dept": id.DeptID,
		"Component": "flows", "Trace": claim.Trace, "Feature": "llm.answer"} {
		r.Header.Set("X-Lumo-"+k, v)
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	scope, _ := json.Marshal([]any{id, claim.Trace, json.RawMessage(body)})
	hash := sha256.Sum256(scope)
	job := &gateway.FlowWake{Operation: claim.Operation, Realm: id.Realm, Fingerprint: hex.EncodeToString(hash[:]), Expires: claim.Expires, Receipt: claim.Receipt}
	s.serveChat(w, r, job)
}

func flowRouteFingerprint(input string, p store.Deployment) string {
	raw, _ := json.Marshal([]any{input, p.ID, p.ActualModel, p.PriceInPerMtok, p.PriceOutPerMtok})
	h := sha256.Sum256(raw)
	return hex.EncodeToString(h[:])
}

func (s *Server) flowAdmission(w http.ResponseWriter, r *http.Request, p store.Deployment, job *gateway.FlowWake) (*gateway.ProviderAdmission, bool) {
	if job == nil {
		return nil, true
	}
	up := gateway.Upstream{BaseURL: p.UpstreamBaseURL, APIKey: p.APIKey}
	count := func(reason string) {
		observability.AddGaugeWithLabels("lumo_llm_flow_capacity_total", 1, map[string]string{"decision": reason})
	}
	if s.capacity.Mode == "shadow" {
		state, err := s.gw.ProviderStatus(r.Context(), up)
		switch {
		case err != nil:
			count("shadow_unavailable")
		case time.Now().Before(state.RetryAt):
			count("shadow_cooling")
		case state.PendingRequests > 0:
			count("shadow_in_flight")
		default:
			count("shadow_ready")
		}
		return nil, true
	}
	job.Fingerprint = flowRouteFingerprint(job.Fingerprint, p)
	ticket, err := s.gw.AdmitFlow(r.Context(), up, *job)
	var wait *gateway.FlowWait
	switch {
	case errors.As(err, &wait):
		count("deferred_" + wait.Reason)
		w.Header().Set("Retry-After", strconv.Itoa(max(1, int(math.Ceil(wait.RetryAfter.Seconds())))))
		w.Header().Set("X-Lumo-Capacity", "not-dispatched")
		w.Header().Set("X-Lumo-Capacity-Reason", wait.Reason)
		w.Header().Set(observability.CapacityReceiptHeader, wait.Receipt)
		writeErr(w, http.StatusTooEarly, "capacity_wait", "scheduled answer not dispatched")
	case errors.Is(err, gateway.ErrFlowConsumed):
		count("suppressed")
		writeErr(w, 409, "capacity_conflict", "operation already admitted, expired or changed")
	case err != nil:
		count("unavailable")
		writeErr(w, 503, "capacity_unavailable", "provider capacity unavailable")
	default:
		count("admitted")
		return &ticket, true
	}
	return nil, false
}
