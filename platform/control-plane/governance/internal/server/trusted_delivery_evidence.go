package server

import "net/http"

func (s *Server) deliveryEvidenceChoices(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	if _, ok = s.taskParticipant(w, r, c); !ok {
		return
	}
	for key, values := range r.URL.Query() {
		if key != "cursor" || len(values) != 1 {
			writeError(w, 400, "invalid_filter", "only one evidence cursor is accepted")
			return
		}
	}
	out, err := s.store.DeliveryEvidenceChoices(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), c.userID, r.URL.Query().Get("cursor"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}
