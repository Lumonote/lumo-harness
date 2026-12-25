package server

import (
	"encoding/json"
	"io"
	"net/http"
	"strconv"

	"github.com/lumo-harness/platform/connector-gateway/internal/effects"
)

func (s *Server) handleUnresolved(w http.ResponseWriter, r *http.Request) {
	caller, err := s.auth.Authenticate(r)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, err.Error())
		return
	}
	for key, values := range r.URL.Query() {
		if (key != "cursor" && key != "limit") || len(values) != 1 {
			writeErr(w, 400, "invalid execution queue parameters")
			return
		}
	}
	limit := 50
	if raw := r.URL.Query().Get("limit"); raw != "" {
		limit, err = strconv.Atoi(raw)
		if err != nil || limit < 1 || limit > 100 {
			writeErr(w, 400, "limit must be between 1 and 100")
			return
		}
	}
	page, err := s.gw.Unresolved(r.Context(), caller, r.URL.Query().Get("cursor"), limit)
	if err != nil {
		status, code := classify(err)
		writeJSON(w, status, map[string]string{"error": err.Error(), "code": code})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, page)
}

func (s *Server) handleExecution(w http.ResponseWriter, r *http.Request) {
	caller, err := s.auth.Authenticate(r)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, err.Error())
		return
	}
	receipt, err := s.gw.Execution(r.Context(), caller, r.PathValue("id"))
	if err != nil {
		status, code := classify(err)
		writeJSON(w, status, map[string]string{"error": err.Error(), "code": code})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, receipt)
}
func (s *Server) handleInvestigate(w http.ResponseWriter, r *http.Request) {
	caller, err := s.auth.Authenticate(r)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, err.Error())
		return
	}
	var note effects.Investigation
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&note); err != nil || decoder.Decode(&struct{}{}) != io.EOF {
		writeErr(w, http.StatusBadRequest, "invalid investigation evidence")
		return
	}
	receipt, err := s.gw.Investigate(r.Context(), caller, r.PathValue("id"), note)
	if err != nil {
		status, code := classify(err)
		writeJSON(w, status, map[string]string{"error": err.Error(), "code": code})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, receipt)
}

func (s *Server) handleQueryExecution(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	caller, err := s.auth.Authenticate(r)
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	record, err := s.gw.QueryExecution(r.Context(), caller, r.PathValue("id"), nil)
	if err != nil {
		status, code := classify(err)
		writeJSON(w, status, map[string]string{"error": err.Error(), "code": code})
		return
	}
	writeJSON(w, 200, record)
}
