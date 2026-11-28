package server

import "net/http"

// runtimeDevices is a fleet directory for the Scheduler. Unlike user APIs it
// spans realms and therefore must only be registered with the service-token
// middleware. It exposes capacity and leases, never enrollment credentials.
func (s *Server) runtimeDevices(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	nodes, err := s.store.RuntimeDevices(r.Context())
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"nodes": nodes})
}
