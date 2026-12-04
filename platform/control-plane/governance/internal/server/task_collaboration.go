package server

import (
	"net/http"
	"strings"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func (s *Server) taskCollaborators(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	task, ok := s.taskViewer(w, r, c)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		s.writeTaskCollaboratorSet(w, r, c, task)
		return
	}
	if r.Method != http.MethodPut {
		writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		return
	}
	if !isRealmAdmin(c) && task.RequesterUserID != c.userID {
		writeError(w, http.StatusForbidden, "forbidden", "only the requester or realm administrator can manage task collaborators")
		return
	}
	var req struct {
		Collaborators    []domain.TaskCollaborator `json:"collaborators"`
		ExpectedRevision *int64                    `json:"expected_revision"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.ExpectedRevision == nil || *req.ExpectedRevision < 0 {
		writeError(w, http.StatusBadRequest, "bad_request", "expected_revision is required; read collaborators before saving")
		return
	}
	if err := s.store.ReplaceTaskCollaborators(r.Context(), c.realm, task.ID, c.userID, req.Collaborators, *req.ExpectedRevision); err != nil {
		s.respondStoreError(w, err)
		return
	}
	s.writeTaskCollaboratorSet(w, r, c, task)
}

func (s *Server) writeTaskCollaboratorSet(w http.ResponseWriter, r *http.Request, c caller, task domain.DelegatedTask) {
	items, err := s.store.ListTaskCollaborators(r.Context(), c.realm, task.ID)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	sources, err := s.store.TaskAuthoritySources(r.Context(), c.realm, task.ID, c.userID)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	review, err := s.store.TaskActionAllowed(r.Context(), c.realm, task.ID, c.userID, "review", isRealmAdmin(c))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	publish, err := s.store.TaskActionAllowed(r.Context(), c.realm, task.ID, c.userID, "publish", isRealmAdmin(c))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"collaborators": items.Collaborators, "revision": items.Revision, "can_manage": isRealmAdmin(c) || task.RequesterUserID == c.userID, "authority_sources": sources, "actions": map[string]bool{"review": review, "publish": publish}})
}

func (s *Server) taskArtifacts(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	var task domain.DelegatedTask
	if r.Method == http.MethodGet {
		task, ok = s.taskViewer(w, r, c)
	} else {
		task, ok = s.taskParticipant(w, r, c)
	}
	if !ok {
		return
	}
	runID := strings.TrimSpace(r.PathValue("runID"))
	if r.Method == http.MethodGet {
		items, err := s.store.ListTaskArtifacts(r.Context(), c.realm, task.ID, runID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		mutable, err := s.store.TaskArtifactWithdrawalAvailable(r.Context(), c.realm, task.ID, runID)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		contributor := isRealmAdmin(c)
		if !contributor {
			access, err := s.store.TaskAccess(r.Context(), c.realm, task.ID, c.userID)
			if err != nil {
				s.respondStoreError(w, err)
				return
			}
			contributor = access == "contributor"
		}
		for i := range items {
			items[i].CanWithdraw = mutable && contributor && (isRealmAdmin(c) || task.RequesterUserID == c.userID || items[i].CreatedBy == c.userID)
		}
		writeJSON(w, http.StatusOK, map[string]any{"artifacts": items})
		return
	}
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		return
	}
	var req struct {
		Name        string `json:"name"`
		ContentType string `json:"content_type"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	artifact, err := s.store.ReserveTaskArtifact(r.Context(), domain.TaskArtifact{
		ID: newID("artifact"), Realm: c.realm, TaskID: task.ID, RunID: runID,
		Name: req.Name, ContentType: req.ContentType, CreatedBy: c.userID,
	}, isRealmAdmin(c))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, artifact)
}

func (s *Server) completeTaskArtifact(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	if _, ok := s.taskParticipant(w, r, c); !ok {
		return
	}
	var req struct {
		StorageKey string `json:"storage_key"`
		SHA256     string `json:"sha256"`
		SizeBytes  int64  `json:"size_bytes"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	artifact, err := s.store.CompleteTaskArtifact(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), r.PathValue("artifactID"), req.StorageKey, req.SHA256, req.SizeBytes, c.userID, isRealmAdmin(c))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, artifact)
}

func (s *Server) withdrawTaskArtifact(w http.ResponseWriter, r *http.Request) {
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
	var req struct {
		Reason         string `json:"reason"`
		ExpectedSHA256 string `json:"expected_sha256"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if err := s.store.WithdrawTaskArtifact(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), r.PathValue("artifactID"), c.userID, req.Reason, req.ExpectedSHA256, isRealmAdmin(c)); err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"withdrawn": true})
}

// taskArtifactStorage is only used by the Lumo host while streaming an
// artifact. Browser-facing Lumo routes never proxy this response.
func (s *Server) taskArtifactStorage(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	if r.URL.Query().Get("access") == "contributor" {
		if _, ok := s.taskParticipant(w, r, c); !ok {
			return
		}
	} else if _, ok := s.taskViewer(w, r, c); !ok {
		return
	}
	artifact, err := s.store.GetTaskArtifact(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), r.PathValue("artifactID"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"storage_key": artifact.StorageKey, "sha256": artifact.SHA256, "size_bytes": artifact.SizeBytes,
		"name": artifact.Name, "content_type": artifact.ContentType,
	})
}
