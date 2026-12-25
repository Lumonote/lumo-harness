package server

import (
	"context"
	"net/http"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

// Finish the per-item RPCs, recheck the batch's grants at one Collaborator
// statement snapshot, then resolve the complete response in one Governance
// snapshot. The grant decision is not a lease across these two services.
func (s *Server) readablePublishedMemories(ctx context.Context, c caller, project string, refs []store.PublishedMemoryRef) ([]domain.ProjectMemory, error) {
	snapshots, err := s.store.ResolvePublishedMemories(ctx, c.realm, project, c.userID, refs, isRealmAdmin(c))
	if err != nil {
		return nil, err
	}
	authorized := make([]store.PublishedMemoryRef, 0, len(snapshots))
	before := map[string]domain.ProjectMemory{}
	for _, m := range snapshots {
		allowed, err := s.collaborationTaskVisible(ctx, c, m.TaskID, project)
		if err != nil {
			return nil, err
		}
		if !allowed {
			continue
		}
		allowed, err = s.memorySpaceVisible(ctx, c, project, m.SpaceID, m.SpaceIncarnation, "read")
		if err != nil {
			return nil, err
		}
		if !allowed {
			continue
		}
		authorized = append(authorized, store.PublishedMemoryRef{ID: m.ID, Revision: m.Revision})
		before[m.ID] = m
	}
	spaces := make([]memorySpaceRef, 0, len(authorized))
	for _, ref := range authorized {
		m := before[ref.ID]
		spaces = append(spaces, memorySpaceRef{SpaceID: m.SpaceID, Incarnation: m.SpaceIncarnation})
	}
	currentReads, err := s.currentMemorySpaceReads(ctx, c, project, spaces)
	if err != nil {
		return nil, err
	}
	finalRefs := make([]store.PublishedMemoryRef, 0, len(authorized))
	for _, ref := range authorized {
		m := before[ref.ID]
		if currentReads[memorySpaceRef{SpaceID: m.SpaceID, Incarnation: m.SpaceIncarnation}] {
			finalRefs = append(finalRefs, ref)
		}
	}
	current, err := s.store.ResolvePublishedMemories(ctx, c.realm, project, c.userID, finalRefs, isRealmAdmin(c))
	if err != nil {
		return nil, err
	}
	visible, now := []domain.ProjectMemory{}, time.Now()
	for _, m := range current {
		snapshot, ok := before[m.ID]
		if ok && m.SpaceID == snapshot.SpaceID && m.SpaceIncarnation == snapshot.SpaceIncarnation && m.TaskID == snapshot.TaskID && m.RunID == snapshot.RunID && m.ArtifactID == snapshot.ArtifactID && m.SourceSHA256 == snapshot.SourceSHA256 && m.Text == snapshot.Text && m.Title == snapshot.Title && (m.ExpiresAt == nil || m.ExpiresAt.After(now)) {
			visible = append(visible, m)
		}
	}
	return visible, nil
}

func (s *Server) resolveProjectMemories(w http.ResponseWriter, r *http.Request) {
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
	var req struct {
		Candidates []store.PublishedMemoryRef `json:"candidates"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Candidates == nil || len(req.Candidates) > 100 {
		writeError(w, 400, "invalid_candidates", "expected at most 100 candidate references")
		return
	}
	seen := map[string]bool{}
	for _, candidate := range req.Candidates {
		if len(candidate.ID) == 0 || len(candidate.ID) > 200 || candidate.Revision < 1 || seen[candidate.ID] {
			writeError(w, 400, "invalid_candidates", "candidate references must be unique and versioned")
			return
		}
		seen[candidate.ID] = true
	}
	visible, err := s.readablePublishedMemories(r.Context(), c, project, req.Candidates)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"memories": visible})
}
