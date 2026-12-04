package server

import (
	"encoding/json"
	"github.com/lumo-harness/platform/connector-gateway/contract"
	"github.com/lumo-harness/platform/flows/internal/domain"
	"net/http"
	"strings"
)

func (s *Server) previewFlow(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	f, err := s.store.GetFlow(r.Context(), r.PathValue("id"), c.realm)
	if err != nil {
		writeJSON(w, 404, map[string]string{"error": "flow not found"})
		return
	}
	if _, ok = s.requireProjectMember(w, r, f.ProjectID, c); !ok {
		return
	}
	var request struct {
		Definition json.RawMessage `json:"definition"`
		Input      any             `json:"input"`
		DryRun     bool            `json:"dryRun"`
	}
	if !decodeRecovery(w, r, &request) {
		return
	}
	if _, err := contract.Canonical(request.Definition); err != nil {
		writeJSON(w, 400, map[string]string{"error": "invalid flow definition: " + err.Error()})
		return
	}
	var def domain.Definition
	decoder := json.NewDecoder(strings.NewReader(string(request.Definition)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&def); err != nil {
		writeJSON(w, 400, map[string]string{"error": "invalid flow definition: " + err.Error()})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, s.engine.PreviewDefinition(&def, request.Input, request.DryRun))
}
