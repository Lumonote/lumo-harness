package server

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

func (s *Server) handleAgentHung(w http.ResponseWriter, r *http.Request) {
	realm, ok := requestRealm(w, r)
	if !ok {
		return
	}
	var body struct {
		TaskID       string `json:"task_id"`
		Attempt      int    `json:"attempt"`
		LastActivity int64  `json:"last_activity"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&body) != nil || decoder.Decode(new(any)) != io.EOF || strings.TrimSpace(body.TaskID) == "" || len(body.TaskID) > 256 || body.Attempt < 1 || body.LastActivity < 0 || r.PathValue("nodeId") == "" {
		writeError(w, 400, "bad-request", "invalid hung assignment")
		return
	}
	applied, err := s.store.RecordAgentHung(r.Context(), realm, body.TaskID, r.PathValue("nodeId"), body.Attempt, body.LastActivity)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	if applied {
		s.log.Warn("node.agent.hung", "task_id", body.TaskID, "node_id", r.PathValue("nodeId"), "attempt", body.Attempt)
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"recorded": applied, "recovery": "await-stopped-checkpoint"})
}
