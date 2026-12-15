package server

import (
	"net/http"
	"strconv"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func (s *Server) registerWorkforceProgressRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/workforce/progress", s.workforceProgress)
	mux.HandleFunc("GET /v1/workforce/inbox", s.personalInbox)
	mux.HandleFunc("PUT /v1/workforce/inbox/{taskID}/read", s.personalInbox)
}

func (s *Server) personalInbox(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	category, limit := r.URL.Query().Get("category"), 50
	for key, values := range r.URL.Query() {
		if (key != "category" && key != "limit" && key != "cursor") || len(values) != 1 || r.Method != http.MethodGet {
			writeError(w, 400, "invalid_filter", "unknown or repeated inbox parameter")
			return
		}
	}
	if category == "" {
		category = "all"
	}
	if category != "all" && category != "assigned" && category != "review" && category != "help" {
		writeError(w, 400, "invalid_filter", "invalid inbox category")
		return
	}
	if raw := r.URL.Query().Get("limit"); raw != "" {
		var err error
		limit, err = strconv.Atoi(raw)
		if err != nil || limit < 1 || limit > 200 {
			writeError(w, 400, "invalid_limit", "limit must be between 1 and 200")
			return
		}
	}
	after, encode, err := store.WorkforceProgressCursor(c.realm, c.userID, "inbox:"+category, domain.WorkforceProgressFilter{}, r.URL.Query().Get("cursor"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	items, err := s.store.WorkforceProgressSnapshot(r.Context(), c.realm, c.userID, false, false, isRealmAdmin(c))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	visible := make([]domain.WorkforceProgressItem, 0, len(items))
	for _, item := range items {
		decision, err := s.permissionDecision(r.Context(), c, actionDelegate, domain.PermissionResource{Kind: "task", ID: item.Task.ID, ProjectID: item.Task.ProjectID})
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		if decision.Allowed {
			visible = append(visible, item)
		}
	}
	alerts, err := s.store.ManagerEscalations(r.Context(), c.realm, c.userID, visible)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	entries := store.InboxWithEscalations(visible, c.userID, alerts)
	if r.Method == http.MethodPut {
		var body struct {
			Revision string `json:"revision"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		for _, entry := range entries {
			if entry.ID != r.PathValue("taskID") {
				continue
			}
			if body.Revision != entry.Revision {
				writeError(w, http.StatusConflict, "inbox_changed", "task changed; reload before marking it read")
				return
			}
			if err := s.store.MarkInboxRead(r.Context(), c.realm, c.userID, entry.ID, entry.Revision); err != nil {
				s.respondStoreError(w, err)
				return
			}
			entry.Read = true
			writeJSON(w, http.StatusOK, entry)
			return
		}
		writeError(w, http.StatusNotFound, "not_found", "inbox entry is no longer visible")
		return
	}
	if err := s.store.ApplyInboxReads(r.Context(), c.realm, c.userID, entries); err != nil {
		s.respondStoreError(w, err)
		return
	}
	page := struct {
		Items      []store.InboxEntry `json:"items"`
		Total      int                `json:"total"`
		Unread     int                `json:"unread"`
		NextCursor string             `json:"next_cursor"`
	}{Items: []store.InboxEntry{}}
	for _, entry := range entries {
		if category != "all" && entry.Category != category {
			continue
		}
		page.Total++
		if !entry.Read {
			page.Unread++
		}
		if !after(domain.DelegatedTask{ID: entry.ID, CreatedAt: entry.CreatedAt}) {
			continue
		}
		if len(page.Items) < limit {
			page.Items = append(page.Items, entry)
		} else if page.NextCursor == "" {
			last := page.Items[len(page.Items)-1]
			page.NextCursor = encode(domain.DelegatedTask{ID: last.ID, CreatedAt: last.CreatedAt})
		}
	}
	writeJSON(w, http.StatusOK, page)
}
