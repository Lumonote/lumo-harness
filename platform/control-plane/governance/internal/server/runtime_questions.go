package server

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func (s *Server) runtimeQuestion(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.requireCluster(w) {
		return
	}
	realm := strings.TrimSpace(r.Header.Get("X-Lumo-Realm"))
	if realm == "" || len(r.Header.Values("X-Lumo-Realm")) != 1 || strings.TrimSpace(s.cfg.ControlPlaneToken) == "" {
		writeError(w, http.StatusUnauthorized, "unavailable_identity", "runtime authentication and realm required")
		return
	}
	var cmd domain.RuntimeQuestionCommand
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	decoder.DisallowUnknownFields()
	if r.URL.RawQuery != "" || decoder.Decode(&cmd) != nil || decoder.Decode(new(any)) != io.EOF || !cmd.Valid() || cmd.RunID != r.PathValue("runID") {
		writeError(w, http.StatusBadRequest, "invalid_runtime_question", "invalid clarification command or execution identity")
		return
	}
	out, err := s.store.RuntimeQuestion(r.Context(), realm, cmd)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}
