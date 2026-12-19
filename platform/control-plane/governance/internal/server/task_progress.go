package server

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

// Reuse only common facts within one read, never across requests. Task ACLs
// were evaluated by the snapshot query; OPA still sees each individual ID.
func (s *Server) taskPageAccess(ctx context.Context, c caller) (func(string, string) (bool, error), error) {
	roles, err := s.resolveRolePolicy(ctx, c)
	if err != nil {
		return nil, err
	}
	projects := make(map[string]*bool)
	return func(project, task string) (bool, error) {
		if projects[project] == nil && strings.TrimSpace(project) != "" {
			allowed, err := s.store.PermissionProjectAccess(ctx, c.realm, project, c.userID, isRealmAdmin(c))
			if err != nil {
				return false, err
			}
			projects[project] = &allowed
		}
		resource := domain.PermissionResource{Realm: c.realm, ProjectID: project, Kind: "task", ID: task}
		decision, err := s.permissionWithFacts(ctx, c, actionDelegate, resource, roles, projects[project], nil)
		return decision.Allowed, err
	}, nil
}

func (s *Server) taskProgress(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	if r.Method == http.MethodPut {
		if _, ok := s.taskParticipant(w, r, c); !ok {
			return
		}
		if !s.requireExecutionReporter(w, r, c) {
			return
		}
		var update domain.TaskProgressUpdate
		if !decodeJSON(w, r, &update) {
			return
		}
		progress, err := s.store.RecordTaskProgress(r.Context(), c.realm, r.PathValue("taskID"), update, c.userID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, progress)
		return
	}
	task, ok := s.taskViewer(w, r, c)
	if !ok {
		return
	}
	view, err := s.store.TaskProgress(r.Context(), c.realm, r.PathValue("taskID"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	if view.CanUpdate && !isRealmAdmin(c) {
		access, err := s.store.TaskAccess(r.Context(), c.realm, r.PathValue("taskID"), c.userID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		view.CanUpdate = access == "contributor"
	}
	if view.CanUpdate {
		view.CanUpdate, err = s.store.TaskProgressRoleAllowed(r.Context(), c.realm, c.userID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
	}
	if view.CanUpdate {
		decision, err := s.permissionDecision(r.Context(), c, actionExecutionUpdate, domain.PermissionResource{Kind: "task", ID: task.ID, ProjectID: task.ProjectID})
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		view.CanUpdate = decision.Allowed
	}
	writeJSON(w, http.StatusOK, view)
}

// Workforce summaries cover every authorized row matching the filters, before
// pagination. Snapshot rows and the same permission decisions feed both views.
func (s *Server) workforceProgress(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	allowedParameters := map[string]bool{"scope": true, "limit": true, "cursor": true, "q": true, "risk": true, "worker_kind": true, "project_id": true}
	for key, values := range r.URL.Query() {
		if !allowedParameters[key] || len(values) != 1 {
			writeError(w, http.StatusBadRequest, "invalid_filter", "unknown or repeated workforce parameter")
			return
		}
	}
	scope := strings.TrimSpace(r.URL.Query().Get("scope"))
	if scope == "" {
		scope = "mine"
	}
	switch scope {
	case "mine":
	case "all":
		if !isRealmAdmin(c) {
			writeError(w, http.StatusForbidden, "forbidden", "realm administration is required for all workforce tasks")
			return
		}
	case "department":
		if !c.roles["dept_manager"] && !isRealmAdmin(c) {
			writeError(w, http.StatusForbidden, "forbidden", "department manager role required")
			return
		}
	default:
		writeError(w, http.StatusBadRequest, "invalid_scope", "scope must be mine, department or all")
		return
	}
	limit := 50
	if value := r.URL.Query().Get("limit"); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 1 || parsed > 200 {
			writeError(w, http.StatusBadRequest, "invalid_limit", "limit must be between 1 and 200")
			return
		}
		limit = parsed
	}
	filter := domain.WorkforceProgressFilter{Query: r.URL.Query().Get("q"), Risk: r.URL.Query().Get("risk"), WorkerKind: r.URL.Query().Get("worker_kind"), ProjectID: r.URL.Query().Get("project_id")}
	query := store.WorkforceQuery{Realm: c.realm, UserID: c.userID, Scope: scope, Admin: isRealmAdmin(c), Filter: filter, Cursor: r.URL.Query().Get("cursor"), Limit: limit}
	if s.cfg.PermissionPolicyURL != "" {
		roles, err := s.resolveRolePolicy(r.Context(), c)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		query.Authorize = func(project, task string) (bool, error) {
			// Only rows already admitted by the project membership predicate arrive here.
			var projectAllowed *bool
			if project != "" {
				ok := true
				projectAllowed = &ok
			}
			resource := domain.PermissionResource{Realm: c.realm, ProjectID: project, Kind: "task", ID: task}
			decision, err := s.permissionWithFacts(r.Context(), c, actionDelegate, resource, roles, projectAllowed, nil)
			return decision.Allowed, err
		}
	}
	page, err := s.store.ReadWorkforcePage(r.Context(), query)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func (s *Server) runtimeTaskProgress(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	realm := strings.TrimSpace(r.Header.Get("X-Lumo-Realm"))
	if realm == "" {
		writeError(w, http.StatusUnauthorized, "missing_realm", "X-Lumo-Realm required")
		return
	}
	run, err := s.store.GetTaskRun(r.Context(), realm, r.PathValue("runID"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	if r.Method == http.MethodGet {
		identity := domain.TaskResult{TaskID: run.TaskID, RunID: run.ID, NodeID: r.URL.Query().Get("node_id"), SessionRef: r.URL.Query().Get("session_ref")}
		if !runtimeResultMatches(run, identity) {
			writeError(w, http.StatusForbidden, "execution_mismatch", "progress does not match its durable execution identity")
			return
		}
		view, err := s.store.TaskProgress(r.Context(), realm, run.TaskID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		// A runtime sees only its own checkpoint, not another worker's prior attempts.
		view.History = []domain.TaskProgress{}
		if view.CurrentRunID != run.ID {
			writeError(w, http.StatusConflict, "stale_run", "run is no longer current")
			return
		}
		writeJSON(w, http.StatusOK, view)
		return
	}
	var input struct {
		domain.TaskProgressUpdate
		NodeID     string `json:"node_id"`
		SessionRef string `json:"session_ref"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if input.RunID != run.ID {
		writeError(w, http.StatusBadRequest, "invalid_run", "run_id must match the route")
		return
	}
	progress, err := s.store.RecordRuntimeTaskProgress(r.Context(), realm, run.TaskID, input.TaskProgressUpdate, input.NodeID, input.SessionRef)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, progress)
}
