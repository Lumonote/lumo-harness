package server

import (
	"encoding/json"
	"net/http"

	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func (s *Server) investigateFlowNode(w http.ResponseWriter, r *http.Request) {
	c, f, run, def, ok := s.recoveryContext(w, r)
	if !ok {
		return
	}
	role, active, err := s.store.ManagementProjectRole(r.Context(), f.ProjectID, c.realm, c.user)
	if err != nil || !active || (role != "owner" && role != "editor") {
		s.recoveryError(w, store.ErrManagementForbidden)
		return
	}
	if c.user != run.Executor {
		s.recoveryError(w, store.ErrManagementForbidden)
		return
	}
	var input struct {
		Attempt    int    `json:"attempt"`
		Action     string `json:"action"`
		Outcome    string `json:"outcome"`
		Evidence   string `json:"evidence"`
		Note       string `json:"note"`
		ResourceID string `json:"resourceId"`
	}
	if !decodeRecovery(w, r, &input) {
		return
	}
	node, exists := engine.NodeFor(def, r.PathValue("node"))
	if !exists {
		s.recoveryError(w, store.ErrNotFound)
		return
	}
	if !run.Manual {
		identity, err := s.store.AutomationIdentity(r.Context(), c.realm, f.ID)
		if err != nil || identity.UserID != c.user {
			s.recoveryError(w, store.ErrManagementForbidden)
			return
		}
		c.roles = identity.Roles
		c.depts = []string{identity.DeptID}
	}
	var receipt *store.ManualNodeAttempt
	for i := range run.Nodes {
		n := &run.Nodes[i]
		if n.NodeID == node.ID && (receipt == nil || n.Attempt > receipt.Attempt) {
			receipt = n
		}
	}
	if receipt == nil || receipt.Attempt != input.Attempt || (receipt.Status != "unknown" && receipt.RecoveryReason != "compensation_investigation_required") {
		s.recoveryError(w, store.ErrResumeConflict)
		return
	}
	identity := observability.Identity{Realm: c.realm, UserID: c.user, Roles: c.roles, ProjectID: f.ProjectID}
	if len(c.depts) > 0 {
		identity.DeptID = c.depts[0]
	}
	payload, _ := json.Marshal(map[string]string{"outcome": input.Outcome, "evidence": input.Evidence, "note": input.Note, "resourceId": input.ResourceID})
	if input.Action != "investigate" {
		payload = []byte(`{}`)
	}
	value, err := s.engine.InspectConnectorEffect(engine.WithIdentity(r.Context(), identity), node, receipt.Output, input.Action, payload)
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, value)
}
