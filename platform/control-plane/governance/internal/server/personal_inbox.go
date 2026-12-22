package server

import (
	"net/http"
	"strconv"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func (s *Server) registerWorkforceProgressRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/workforce/portfolio", s.portfolio)
	mux.HandleFunc("GET /v1/workforce/progress", s.workforceProgress)
	mux.HandleFunc("GET /v1/workforce/inbox", s.personalInbox)
	mux.HandleFunc("GET /v1/workforce/questions", s.taskQuestions)
	mux.HandleFunc("GET /v1/tasks/{taskID}/questions", s.taskQuestions)
	mux.HandleFunc("POST /v1/tasks/{taskID}/questions", s.taskQuestions)
	mux.HandleFunc("PUT /v1/workforce/inbox", s.personalInbox)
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
	summary := false
	for key, values := range r.URL.Query() {
		if key == "summary" && len(values) == 1 && values[0] == "1" && r.Method == http.MethodGet && len(r.URL.Query()) == 1 {
			summary = true
			continue
		}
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
	access, err := s.taskPageAccess(r.Context(), c)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	for _, item := range items {
		allowed, err := access(item.Task.ProjectID, item.Task.ID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		if allowed {
			visible = append(visible, item)
		}
	}
	alerts, err := s.store.ManagerEscalations(r.Context(), c.realm, c.userID, visible)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	entries := store.InboxWithEscalations(visible, c.userID, alerts)
	if r.Method == http.MethodPut && r.PathValue("taskID") == "" {
		var body struct {
			Items   []store.InboxMarker `json:"items"`
			Minutes *int                `json:"minutes"`
			Realm   string              `json:"realm"`
			User    string              `json:"user"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if body.Realm != c.realm || body.User != c.userID || body.Minutes == nil {
			writeError(w, 409, "scope_changed", "请重新核对待办账号")
			return
		}
		if err := s.store.UpdateInboxMarkers(r.Context(), c.realm, c.userID, entries, body.Items, *body.Minutes); err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"changed": len(body.Items), "user": c.userID, "realm": c.realm})
		return
	}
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
	if err := s.store.ApplyInboxReminders(r.Context(), c.realm, c.userID, entries); err != nil {
		s.respondStoreError(w, err)
		return
	}
	page := struct {
		Due        int                  `json:"due"`
		Urgent     int                  `json:"urgent"`
		Reviews    int                  `json:"reviews"`
		Deferred   int                  `json:"deferred"`
		Realm      string               `json:"realm"`
		User       string               `json:"user"`
		Notices    []store.ReportNotice `json:"notices,omitempty"`
		Actions    bool                 `json:"actions"`
		Questions  bool                 `json:"questions,omitempty"`
		Items      []store.InboxEntry   `json:"items"`
		Total      int                  `json:"total"`
		Unread     int                  `json:"unread"`
		NextCursor string               `json:"next_cursor"`
	}{Items: []store.InboxEntry{}, Realm: c.realm, User: c.userID, Actions: true, Questions: !summary}
	if !summary && category == "all" && r.URL.Query().Get("cursor") == "" {
		notices, err := s.store.ReportNotices(r.Context(), c.realm, c.userID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		access := map[string]bool{}
		for _, n := range notices {
			if _, known := access[n.Project]; !known {
				d, e := s.permissionDecision(r.Context(), c, actionDelegate, domain.PermissionResource{Kind: "delegation", ProjectID: n.Project})
				if e != nil {
					s.respondStoreError(w, e)
					return
				}
				access[n.Project] = d.Allowed
			}
			if access[n.Project] {
				page.Notices = append(page.Notices, n)
			}
		}
	}
	today := time.Now().UTC().Format(time.DateOnly)
	for _, entry := range entries {
		if category != "all" && entry.Category != category {
			continue
		}
		page.Total++
		if entry.WakeAt != nil {
			page.Deferred++
		} else {
			if entry.Commitment != "" && entry.Commitment <= today {
				page.Due++
			}
			if entry.Urgent {
				page.Urgent++
			}
			if entry.Category == "review" {
				page.Reviews++
			}
		}
		if !entry.Read {
			page.Unread++
		}
		if summary || !after(domain.DelegatedTask{ID: entry.ID, CreatedAt: entry.CreatedAt}) {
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
