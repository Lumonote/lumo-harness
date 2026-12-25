package server

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func (s *Server) registerCollaborationRecords(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/projects/{projectID}/plans", s.projectPlans)
	mux.HandleFunc("POST /v1/projects/{projectID}/plans", s.projectPlans)
	mux.HandleFunc("GET /v1/collaboration/links", s.collaborationLinks)
	mux.HandleFunc("POST /v1/collaboration/links", s.collaborationLinks)
	mux.HandleFunc("GET /v1/projects/{projectID}/memories", s.projectMemories)
	mux.HandleFunc("POST /v1/projects/{projectID}/memories", s.projectMemories)
	mux.HandleFunc("POST /v1/projects/{projectID}/memories/resolve", s.resolveProjectMemories)
	mux.HandleFunc("POST /v1/projects/{projectID}/memories/{memoryID}/publish", s.publishProjectMemory)
	mux.HandleFunc("POST /v1/projects/{projectID}/memories/{memoryID}/withdraw", s.withdrawProjectMemory)
}

func (s *Server) requireCollaborationPrincipal(w http.ResponseWriter, r *http.Request, c caller) bool {
	allowed, err := s.store.CollaborationPrincipalActive(r.Context(), c.realm, c.userID, isRealmAdmin(c))
	if err != nil {
		s.respondStoreError(w, err)
		return false
	}
	if !allowed {
		writeError(w, 403, "forbidden", "current active user and task role required")
		return false
	}
	return true
}

// Reading a persisted reference never grants access. Re-evaluate both current
// task participation and the existing Realm/Project policy for each response.
func (s *Server) collaborationTaskVisible(ctx context.Context, c caller, taskID, projectID string) (bool, error) {
	if !isRealmAdmin(c) {
		access, err := s.store.TaskAccess(ctx, c.realm, taskID, c.userID)
		if err != nil {
			return false, err
		}
		if access == "" {
			return false, nil
		}
	}
	decision, err := s.permissionDecision(ctx, c, actionDelegate, domain.PermissionResource{Kind: "task", ID: taskID, ProjectID: projectID})
	return decision.Allowed, err
}

func collaborationPageLimit(w http.ResponseWriter, r *http.Request, allowed ...string) (int, bool) {
	keys := map[string]bool{"limit": true, "cursor": true}
	for _, key := range allowed {
		keys[key] = true
	}
	for key, values := range r.URL.Query() {
		if !keys[key] || len(values) != 1 {
			writeError(w, 400, "invalid_filter", "unknown or repeated query parameter")
			return 0, false
		}
	}
	limit := 50
	if raw := r.URL.Query().Get("limit"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 || parsed > 200 {
			writeError(w, 400, "invalid_limit", "limit must be between 1 and 200")
			return 0, false
		}
		limit = parsed
	}
	return limit, true
}

func (s *Server) collaborationLinks(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) || !s.requireCollaborationPrincipal(w, r, c) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodPost {
		var req struct {
			ConversationKind string `json:"conversation_kind"`
			ConversationID   string `json:"conversation_id"`
			RoleID           string `json:"role_id"`
			TaskID           string `json:"task_id"`
			Visibility       string `json:"visibility"`
		}
		if !decodeJSON(w, r, &req) {
			return
		}
		r.SetPathValue("taskID", req.TaskID)
		if _, ok = s.taskViewer(w, r, c); !ok {
			return
		}
		link, err := s.store.SaveCollaborationLink(r.Context(), domain.CollaborationLink{ID: newID("link"), Realm: c.realm, CreatedBy: c.userID, ConversationKind: req.ConversationKind, ConversationID: req.ConversationID, RoleID: req.RoleID, TaskID: req.TaskID, Visibility: req.Visibility}, isRealmAdmin(c))
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, 201, link)
		return
	}
	limit, ok := collaborationPageLimit(w, r, "conversation_kind", "conversation_id", "role_id", "project_id")
	if !ok {
		return
	}
	q := r.URL.Query()
	filter := domain.CollaborationLinkFilter{ConversationKind: q.Get("conversation_kind"), ConversationID: q.Get("conversation_id"), ProjectID: q.Get("project_id")}
	if _, exists := q["role_id"]; exists {
		role := q.Get("role_id")
		filter.RoleID = &role
	}
	if (filter.ConversationKind != "" && filter.ConversationKind != "session" && filter.ConversationKind != "room") || len(filter.ConversationID) > 200 || len(filter.ProjectID) > 200 {
		writeError(w, 400, "invalid_filter", "invalid conversation filter")
		return
	}
	links, next, err := s.store.CollaborationLinksPage(r.Context(), c.realm, c.userID, filter, q.Get("cursor"), limit)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	visible := []domain.CollaborationLink{}
	for _, link := range links {
		allowed, err := s.collaborationTaskVisible(r.Context(), c, link.TaskID, link.ProjectID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		if allowed {
			visible = append(visible, link)
		}
	}
	writeJSON(w, 200, map[string]any{"links": visible, "next_cursor": next})
}

func (s *Server) memorySpaceVisible(ctx context.Context, c caller, project, space, incarnation string, required ...string) (bool, error) {
	if incarnation == "" {
		return false, nil
	}
	bound, err := s.store.ProjectMemorySpaceIncarnation(ctx, c.realm, project, space)
	if err != nil {
		return false, err
	}
	if bound != incarnation {
		return false, nil
	}
	allowed, err := s.currentSpacePermissions(ctx, c, space, required...)
	if err != nil {
		return false, err
	}
	if allowed == nil || !*allowed {
		return false, nil
	}
	// The permission RPC can span a deletion/recreation. Never authorize a
	// prior generation using a newly granted same-ID Space's permissions.
	bound, err = s.store.ProjectMemorySpaceIncarnation(ctx, c.realm, project, space)
	return bound == incarnation, err
}

func (s *Server) requireMemorySpace(w http.ResponseWriter, r *http.Request, c caller, project, space, incarnation string, permissions ...string) bool {
	allowed, err := s.memorySpaceVisible(r.Context(), c, project, space, incarnation, permissions...)
	if err != nil {
		s.respondStoreError(w, err)
		return false
	}
	if !allowed {
		writeError(w, 403, "forbidden", "current project Space permission required")
		return false
	}
	return true
}

func (s *Server) requireSupersededMemoryAccess(w http.ResponseWriter, r *http.Request, c caller, project, space, id string) bool {
	if id == "" {
		return true
	}
	prior, err := s.store.GetProjectMemory(r.Context(), c.realm, project, id)
	if err != nil {
		s.respondStoreError(w, err)
		return false
	}
	if prior.SpaceID != space || prior.State != "published" {
		writeError(w, 409, "conflict", "superseded memory must be published in the same project and Space")
		return false
	}
	// Access to the replacement task cannot authorize retiring another task's
	// evidence. Recheck the prior task's current policy on create and publish.
	r.SetPathValue("taskID", prior.TaskID)
	_, ok := s.taskViewer(w, r, c)
	return ok
}

func (s *Server) projectMemories(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) || !s.requireCollaborationPrincipal(w, r, c) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	project := r.PathValue("projectID")
	if !s.requirePermission(r.Context(), w, c, actionDelegate, domain.PermissionResource{Kind: "project-memory", ProjectID: project}) {
		return
	}
	if r.Method == http.MethodPost {
		var req struct {
			RequestKey   string     `json:"request_key"`
			TaskID       string     `json:"task_id"`
			RunID        string     `json:"run_id"`
			ArtifactID   string     `json:"artifact_id"`
			SpaceID      string     `json:"space_id"`
			Title        string     `json:"title"`
			Text         string     `json:"text"`
			ExpiresAt    *time.Time `json:"expires_at"`
			SupersedesID string     `json:"supersedes_id"`
		}
		if !decodeJSON(w, r, &req) {
			return
		}
		r.SetPathValue("taskID", req.TaskID)
		task, ok := s.taskParticipant(w, r, c)
		if !ok {
			return
		}
		if task.ProjectID != project {
			writeError(w, 403, "forbidden", "source task belongs to another project")
			return
		}
		incarnation, err := s.store.ProjectMemorySpaceIncarnation(r.Context(), c.realm, project, req.SpaceID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		if !s.requireMemorySpace(w, r, c, project, req.SpaceID, incarnation, "read", "edit") {
			return
		}
		if !s.requireSupersededMemoryAccess(w, r, c, project, req.SpaceID, req.SupersedesID) {
			return
		}
		m, err := s.store.CreateProjectMemory(r.Context(), domain.ProjectMemory{ID: newID("memory"), RequestKey: req.RequestKey, Realm: c.realm, ProjectID: project, TaskID: req.TaskID, RunID: req.RunID, ArtifactID: req.ArtifactID, SpaceID: req.SpaceID, SpaceIncarnation: incarnation, Title: req.Title, Text: req.Text, CreatedBy: c.userID, ExpiresAt: req.ExpiresAt, SupersedesID: req.SupersedesID}, isRealmAdmin(c))
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, 201, m)
		return
	}
	limit, ok := collaborationPageLimit(w, r, "state", "space_id", "q")
	if !ok {
		return
	}
	q := r.URL.Query()
	filter := domain.ProjectMemoryFilter{State: q.Get("state"), SpaceID: q.Get("space_id"), Query: strings.TrimSpace(q.Get("q"))}
	if filter.State == "" {
		filter.State = "published"
	}
	if (filter.State != "candidate" && filter.State != "published" && filter.State != "withdrawn" && filter.State != "superseded") || len(filter.Query) > 500 || len(filter.SpaceID) > 200 {
		writeError(w, 400, "invalid_filter", "invalid memory filter")
		return
	}
	items, next, err := s.store.ProjectMemoriesPage(r.Context(), c.realm, c.userID, project, filter, q.Get("cursor"), limit)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	if filter.State == "published" {
		refs := make([]store.PublishedMemoryRef, 0, len(items))
		for _, m := range items {
			refs = append(refs, store.PublishedMemoryRef{ID: m.ID, Revision: m.Revision})
		}
		visible, err := s.readablePublishedMemories(r.Context(), c, project, refs)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"memories": visible, "next_cursor": next})
		return
	}
	permissions := []string{"read", "edit"}
	visible := []domain.ProjectMemory{}
	for _, m := range items {
		allowed, err := s.collaborationTaskVisible(r.Context(), c, m.TaskID, project)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		if !allowed {
			continue
		}
		allowed, err = s.memorySpaceVisible(r.Context(), c, project, m.SpaceID, m.SpaceIncarnation, permissions...)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		if allowed {
			visible = append(visible, m)
		}
	}
	writeJSON(w, 200, map[string]any{"memories": visible, "next_cursor": next})
}

func (s *Server) publishProjectMemory(w http.ResponseWriter, r *http.Request) {
	s.transitionProjectMemory(w, r, "publish")
}
func (s *Server) withdrawProjectMemory(w http.ResponseWriter, r *http.Request) {
	s.transitionProjectMemory(w, r, "withdraw")
}
func (s *Server) transitionProjectMemory(w http.ResponseWriter, r *http.Request, action string) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) || !s.requireCollaborationPrincipal(w, r, c) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	var req struct {
		ExpectedRevision int64  `json:"expected_revision"`
		Reason           string `json:"reason"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	m, err := s.store.GetProjectMemory(r.Context(), c.realm, r.PathValue("projectID"), r.PathValue("memoryID"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	r.SetPathValue("taskID", m.TaskID)
	if _, ok = s.taskViewer(w, r, c); !ok {
		return
	}
	if !s.requireMemorySpace(w, r, c, m.ProjectID, m.SpaceID, m.SpaceIncarnation, "read", "publish") {
		return
	}
	if action == "publish" && !s.requireSupersededMemoryAccess(w, r, c, m.ProjectID, m.SpaceID, m.SupersedesID) {
		return
	}
	m, err = s.store.TransitionProjectMemory(r.Context(), c.realm, m.ProjectID, m.ID, c.userID, action, req.Reason, req.ExpectedRevision, isRealmAdmin(c))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, 200, m)
}
