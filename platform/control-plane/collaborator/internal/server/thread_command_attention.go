package server

import (
	"net/http"

	"github.com/lumo-harness/platform/collaborator/internal/store"
)

func (s *Server) handleThreadCommandAttention(w http.ResponseWriter, r *http.Request) {
	ident, ok := s.threadIdentity(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	page, err := s.store.ThreadCommandAttention(r.Context(), string(ident.Realm), ident.UserID, q.Get("project_id"), q.Get("after"))
	if err != nil {
		writeThreadRoundErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func (s *Server) handleReconcileThreadCommand(w http.ResponseWriter, r *http.Request) {
	ident, ok := s.threadIdentity(w, r)
	if !ok {
		return
	}
	var req struct {
		ProjectID string `json:"project_id"`
		TaskID    string `json:"task_id"`
	}
	if !decodeThreadRound(w, r, &req) {
		return
	}
	c, err := s.store.ReconcileThreadCommand(r.Context(), string(ident.Realm), r.PathValue("commandID"), ident.UserID, req.ProjectID, req.TaskID)
	if err != nil {
		writeThreadRoundErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"id": c.ID, "state": c.State})
}

// The coordinator needs the original command to verify parent authority and
// rotate the grant. This service-only route must never be passed to a client.
func (s *Server) handleThreadCommandForRenewal(w http.ResponseWriter, r *http.Request) {
	ident, ok := s.threadIdentity(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	c, err := s.store.CommandAwaitingAuthorization(r.Context(), string(ident.Realm), r.PathValue("commandID"), ident.UserID, q.Get("project_id"), q.Get("task_id"))
	if err != nil {
		writeThreadRoundErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleHoldThreadCommand(w http.ResponseWriter, r *http.Request) {
	ident, ok := s.threadIdentity(w, r)
	if !ok {
		return
	}
	var req struct {
		Node  string `json:"node_id"`
		Token string `json:"claim_token"`
	}
	if !decodeThreadRound(w, r, &req) {
		return
	}
	c, err := s.store.HoldThreadCommand(r.Context(), string(ident.Realm), r.PathValue("commandID"), ident.UserID, req.Node, req.Token)
	if err != nil {
		writeThreadRoundErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleReauthorizeThreadCommand(w http.ResponseWriter, r *http.Request) {
	ident, ok := s.threadIdentity(w, r)
	if !ok {
		return
	}
	var req store.CommandRenewal
	if !decodeThreadRound(w, r, &req) {
		return
	}
	c, err := s.store.ReauthorizeThreadCommand(r.Context(), string(ident.Realm), r.PathValue("commandID"), ident.UserID, req)
	if err != nil {
		writeThreadRoundErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}
