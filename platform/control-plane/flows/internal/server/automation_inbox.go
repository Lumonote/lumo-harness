package server

import (
	"fmt"
	"net/http"
	"unicode/utf8"
)

func automationInboxCursor(r *http.Request) (string, error) {
	for key, values := range r.URL.Query() {
		if key != "cursor" || len(values) != 1 {
			return "", fmt.Errorf("invalid inbox filter")
		}
	}
	cursor := r.URL.Query().Get("cursor")
	if len(cursor) > 256 || !utf8.ValidString(cursor) {
		return "", fmt.Errorf("invalid inbox cursor")
	}
	for _, char := range cursor {
		if char < 32 || char == 127 {
			return "", fmt.Errorf("invalid inbox cursor")
		}
	}
	return cursor, nil
}

func (s *Server) automationInbox(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	cursor, err := automationInboxCursor(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	items, err := s.store.AutomationIssues(r.Context(), c.realm, c.user, cursor)
	if err != nil {
		s.recoveryError(w, err)
		return
	}
	next := ""
	if len(items) > 50 {
		items = items[:50]
		next = items[49].AutomationID
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": next})
}
