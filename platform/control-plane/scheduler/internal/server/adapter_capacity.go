package server

import "net/http"

// This management route is behind the same control-plane bearer middleware as
// placement. Realm attribution is mandatory and no cross-realm rows are returned.
func (s *Server) handleAdapterCapacity(w http.ResponseWriter, r *http.Request) {
	realm, ok := requestRealm(w, r)
	if !ok {
		return
	}
	if r.Header.Get("X-Lumo-User") == "" {
		writeError(w, http.StatusBadRequest, "missing-user", "X-Lumo-User 必填")
		return
	}
	nodes, err := s.catalog.List(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "adapter-directory-unavailable", "无法确认适配器状态")
		return
	}
	rows, err := s.store.AdapterCapacityStatus(r.Context(), realm, nodes)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "capacity-unavailable", "无法读取共享容量状态")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": rows})
}
