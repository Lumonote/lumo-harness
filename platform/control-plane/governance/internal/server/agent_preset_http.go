package server

import (
	"net/http"
	"strings"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

type agentPresetCreateRequest struct {
	OutputProfile      string   `json:"output_profile,omitempty"`
	ProjectID          string   `json:"project_id,omitempty"`
	Name               string   `json:"name"`
	Description        string   `json:"description,omitempty"`
	OwnerUserID        string   `json:"owner_user_id,omitempty"`
	Status             string   `json:"status,omitempty"`
	Version            string   `json:"version,omitempty"`
	Provider           string   `json:"provider"`
	ModelRef           string   `json:"model_ref"`
	SystemPromptRef    string   `json:"system_prompt_ref,omitempty"`
	ConnectorIDs       []string `json:"connector_ids,omitempty"`
	KnowledgeSpaceIDs  []string `json:"knowledge_space_ids,omitempty"`
	MaxConcurrency     int      `json:"max_concurrency,omitempty"`
	TrustLevel         string   `json:"trust_level,omitempty"`
	Residency          string   `json:"residency,omitempty"`
	MaxBudgetCents     int64    `json:"max_budget_cents,omitempty"`
	TimeoutSeconds     int      `json:"timeout_seconds,omitempty"`
	MaxDelegationDepth int      `json:"max_delegation_depth,omitempty"`
}

func (r agentPresetCreateRequest) preset(realm, presetID, ownerUserID string) domain.AgentPreset {
	if strings.TrimSpace(r.OwnerUserID) != "" {
		ownerUserID = r.OwnerUserID
	}
	preset := domain.AgentPreset{
		OutputProfile: r.OutputProfile,
		ID:            presetID, Realm: realm, ProjectID: r.ProjectID, Name: r.Name, Description: r.Description,
		OwnerUserID: ownerUserID, Status: r.Status, Version: r.Version, Provider: r.Provider, ModelRef: r.ModelRef,
		SystemPromptRef: r.SystemPromptRef, ConnectorIDs: r.ConnectorIDs, KnowledgeSpaceIDs: r.KnowledgeSpaceIDs,
		MaxConcurrency: r.MaxConcurrency, TrustLevel: r.TrustLevel, Residency: r.Residency,
		MaxBudgetCents: r.MaxBudgetCents, TimeoutSeconds: r.TimeoutSeconds, MaxDelegationDepth: r.MaxDelegationDepth,
	}
	preset.Normalize()
	return preset
}

// Agent preset PATCH is explicitly sparse; Revision is mandatory so one
// operator cannot silently clobber another operator's configuration update.
type agentPresetPatchRequest struct {
	OutputProfile      *string   `json:"output_profile,omitempty"`
	Revision           int       `json:"revision"`
	ProjectID          *string   `json:"project_id,omitempty"`
	Name               *string   `json:"name,omitempty"`
	Description        *string   `json:"description,omitempty"`
	OwnerUserID        *string   `json:"owner_user_id,omitempty"`
	Status             *string   `json:"status,omitempty"`
	Version            *string   `json:"version,omitempty"`
	Provider           *string   `json:"provider,omitempty"`
	ModelRef           *string   `json:"model_ref,omitempty"`
	SystemPromptRef    *string   `json:"system_prompt_ref,omitempty"`
	ConnectorIDs       *[]string `json:"connector_ids,omitempty"`
	KnowledgeSpaceIDs  *[]string `json:"knowledge_space_ids,omitempty"`
	MaxConcurrency     *int      `json:"max_concurrency,omitempty"`
	TrustLevel         *string   `json:"trust_level,omitempty"`
	Residency          *string   `json:"residency,omitempty"`
	MaxBudgetCents     *int64    `json:"max_budget_cents,omitempty"`
	TimeoutSeconds     *int      `json:"timeout_seconds,omitempty"`
	MaxDelegationDepth *int      `json:"max_delegation_depth,omitempty"`
}

func (r agentPresetPatchRequest) apply(preset *domain.AgentPreset) {
	if r.OutputProfile != nil {
		preset.OutputProfile = *r.OutputProfile
	}
	if r.ProjectID != nil {
		preset.ProjectID = *r.ProjectID
	}
	if r.Name != nil {
		preset.Name = *r.Name
	}
	if r.Description != nil {
		preset.Description = *r.Description
	}
	if r.OwnerUserID != nil {
		preset.OwnerUserID = *r.OwnerUserID
	}
	if r.Status != nil {
		preset.Status = *r.Status
	}
	if r.Version != nil {
		preset.Version = *r.Version
	}
	if r.Provider != nil {
		preset.Provider = *r.Provider
	}
	if r.ModelRef != nil {
		preset.ModelRef = *r.ModelRef
	}
	if r.SystemPromptRef != nil {
		preset.SystemPromptRef = *r.SystemPromptRef
	}
	if r.ConnectorIDs != nil {
		preset.ConnectorIDs = *r.ConnectorIDs
	}
	if r.KnowledgeSpaceIDs != nil {
		preset.KnowledgeSpaceIDs = *r.KnowledgeSpaceIDs
	}
	if r.MaxConcurrency != nil {
		preset.MaxConcurrency = *r.MaxConcurrency
	}
	if r.TrustLevel != nil {
		preset.TrustLevel = *r.TrustLevel
	}
	if r.Residency != nil {
		preset.Residency = *r.Residency
	}
	if r.MaxBudgetCents != nil {
		preset.MaxBudgetCents = *r.MaxBudgetCents
	}
	if r.TimeoutSeconds != nil {
		preset.TimeoutSeconds = *r.TimeoutSeconds
	}
	if r.MaxDelegationDepth != nil {
		preset.MaxDelegationDepth = *r.MaxDelegationDepth
	}
}

func canManageAgentPreset(c caller, preset domain.AgentPreset) bool {
	return isRealmAdmin(c) || preset.OwnerUserID == c.userID
}

func (s *Server) listAgentPresets(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok {
		return
	}
	presets, err := s.store.ListAgentPresets(r.Context(), c.realm)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	if !isRealmAdmin(c) {
		owned := presets[:0]
		for _, preset := range presets {
			if preset.OwnerUserID == c.userID {
				owned = append(owned, preset)
			}
		}
		presets = owned
	}
	writeJSON(w, http.StatusOK, map[string]any{"agent_presets": presets})
}

func (s *Server) createAgentPreset(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !requireRealmAdmin(w, c) {
		return
	}
	var req agentPresetCreateRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	preset, err := s.store.CreateAgentPreset(r.Context(), req.preset(c.realm, newID("agent"), c.userID))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, preset)
}

func (s *Server) getAgentPreset(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok {
		return
	}
	preset, err := s.store.GetAgentPreset(r.Context(), c.realm, r.PathValue("presetID"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	if !canManageAgentPreset(c, preset) {
		writeError(w, http.StatusForbidden, "forbidden", "agent preset is not managed by this caller")
		return
	}
	writeJSON(w, http.StatusOK, preset)
}

func (s *Server) updateAgentPreset(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok {
		return
	}
	preset, err := s.store.GetAgentPreset(r.Context(), c.realm, r.PathValue("presetID"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	if !canManageAgentPreset(c, preset) {
		writeError(w, http.StatusForbidden, "forbidden", "agent preset is not managed by this caller")
		return
	}
	var req agentPresetPatchRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Revision < 1 {
		writeError(w, http.StatusBadRequest, "bad_request", "revision is required")
		return
	}
	if !isRealmAdmin(c) && ((req.OwnerUserID != nil && *req.OwnerUserID != preset.OwnerUserID) || (req.ProjectID != nil && *req.ProjectID != preset.ProjectID)) {
		writeError(w, http.StatusForbidden, "forbidden", "only a realm admin can transfer ownership or project scope")
		return
	}
	req.apply(&preset)
	updated, err := s.store.UpdateAgentPreset(r.Context(), preset, req.Revision)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}
