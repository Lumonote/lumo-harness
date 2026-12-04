package server

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/lumo-harness/platform/collaborator/internal/store"
)

func (s *Server) handleSpacePermissionsBatch(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil {
		http.Error(w, "space identity source unavailable", http.StatusServiceUnavailable)
		return
	}
	ident, err := s.auth.Authenticate(r)
	if err != nil || strings.TrimSpace(ident.UserID) == "" || strings.TrimSpace(string(ident.Realm)) == "" {
		http.Error(w, "trusted caller identity required", http.StatusUnauthorized)
		return
	}
	if len(r.URL.Query()) != 0 {
		http.Error(w, "query identity is not accepted", http.StatusBadRequest)
		return
	}
	var input struct {
		ProjectID string                     `json:"project_id"`
		Spaces    []store.PermissionSpaceRef `json:"spaces"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 96<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(&struct{}{}) != io.EOF {
		http.Error(w, "invalid Space permission batch", http.StatusBadRequest)
		return
	}
	facts, err := s.store.ProjectSpacePermissions(r.Context(), string(ident.Realm), input.ProjectID, ident.UserID, input.Spaces)
	if err != nil {
		writeSpaceGrantError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"realm": ident.Realm, "project_id": input.ProjectID, "user_id": ident.UserID, "spaces": facts})
}
