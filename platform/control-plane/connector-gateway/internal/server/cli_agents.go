package server

import (
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"net/http"
)

func (s *Server) handleCLIAgents(w http.ResponseWriter, r *http.Request) {
	caller, err := s.auth.Authenticate(r)
	if err != nil {
		writeErr(w, 401, "authentication required")
		return
	}
	if !hasAnyRole(caller.Roles, s.AdminRoles) {
		writeErr(w, 403, "CLI agent discovery requires administrator identity")
		return
	}
	connectors, err := s.reg.List(r.Context(), caller.Realm)
	if err != nil {
		writeErr(w, 503, "CLI agent catalog unavailable")
		return
	}
	items := []*domain.CLIAgent{}
	for _, c := range connectors {
		if c.Protocol == domain.ProtocolCLIAgent && c.CLIAgent != nil {
			items = append(items, c.CLIAgent)
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"items": items})
}
