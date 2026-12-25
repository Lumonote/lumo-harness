package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"

	"github.com/lumo-harness/platform/connector-gateway/contract"
	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func decodeRecovery(w http.ResponseWriter, r *http.Request, out any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	d.DisallowUnknownFields()
	if err := d.Decode(out); err != nil {
		writeJSON(w, 400, map[string]string{"error": "invalid recovery request"})
		return false
	}
	if err := d.Decode(&struct{}{}); err != io.EOF {
		writeJSON(w, 400, map[string]string{"error": "unexpected trailing request"})
		return false
	}
	return true
}
func (s *Server) recoveryContext(w http.ResponseWriter, r *http.Request) (caller, *domain.Flow, store.RunExecution, *domain.Definition, bool) {
	c, ok := s.authenticate(w, r)
	if !ok {
		return c, nil, store.RunExecution{}, nil, false
	}
	f, err := s.store.GetFlow(r.Context(), r.PathValue("id"), c.realm)
	if err != nil {
		writeJSON(w, 404, map[string]string{"error": "flow not found"})
		return c, nil, store.RunExecution{}, nil, false
	}
	if _, ok = s.requireProjectMember(w, r, f.ProjectID, c); !ok {
		return c, f, store.RunExecution{}, nil, false
	}
	id, err := strconv.ParseInt(r.PathValue("run"), 10, 64)
	if err != nil || id < 1 {
		writeJSON(w, 400, map[string]string{"error": "invalid run id"})
		return c, f, store.RunExecution{}, nil, false
	}
	run, err := s.store.RunExecution(r.Context(), c.realm, f.ID, id)
	if err != nil {
		s.recoveryError(w, err)
		return c, f, run, nil, false
	}
	var def domain.Definition
	if err = json.Unmarshal(run.Definition, &def); err != nil {
		s.recoveryError(w, err)
		return c, f, run, nil, false
	}
	return c, f, run, &def, true
}
func (s *Server) recoveryError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrResumeConflict), errors.Is(err, store.ErrRunFinalized):
		writeJSON(w, 409, map[string]string{"error": err.Error()})
	case errors.Is(err, store.ErrNotFound):
		writeJSON(w, 404, map[string]string{"error": "run not found"})
	default:
		s.writeManagementError(w, err)
	}
}
func (s *Server) resumeRun(w http.ResponseWriter, r *http.Request) {
	c, f, prior, def, ok := s.recoveryContext(w, r)
	if !ok {
		return
	}
	if prior.Executor != c.user {
		s.recoveryError(w, store.ErrManagementForbidden)
		return
	}
	var request struct{}
	if !decodeRecovery(w, r, &request) {
		return
	}
	if !prior.Manual {
		identity, err := s.store.AutomationIdentity(r.Context(), c.realm, f.ID)
		if err != nil || identity.UserID != c.user {
			s.recoveryError(w, store.ErrManagementForbidden)
			return
		}
		c.roles = identity.Roles
		c.depts = []string{identity.DeptID}
	}
	run, err := s.store.ResumeRun(r.Context(), c.realm, c.user, f.ID, prior.ID)
	if err != nil {
		s.recoveryError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), store.RunTimeout)
	defer cancel()
	identity := observability.Identity{Realm: c.realm, UserID: c.user, Roles: c.roles, ProjectID: f.ProjectID}
	if len(c.depts) > 0 {
		identity.DeptID = c.depts[0]
	}
	ctx = engine.WithIdentity(ctx, identity)
	if !run.Manual {
		ctx = engine.WithWakeTrace(ctx, domain.WakeTrace(run.TriggerID))
	}
	ctx, err = engine.WithBotScope(ctx, run.BotScope, f.ID, run.FlowVersion)
	if err != nil {
		_, _ = s.store.FinishRun(ctx, run.ID, run.Generation, "failed", err)
		s.recoveryError(w, err)
		return
	}
	var input any
	if err = json.Unmarshal(run.Input, &input); err != nil {
		_, _ = s.store.FinishRun(ctx, run.ID, run.Generation, "failed", err)
		s.recoveryError(w, err)
		return
	}
	finished, err := s.engine.RunDurable(ctx, s.store, run.ManualRun, def, input)
	if err != nil {
		s.recoveryError(w, err)
		return
	}
	w.Header().Set("X-Lumo-Flow-Run", strconv.FormatInt(run.ID, 10))
	s.writeManualRun(w, finished)
}
func (s *Server) decideNode(w http.ResponseWriter, r *http.Request) {
	c, f, run, def, ok := s.recoveryContext(w, r)
	if !ok {
		return
	}
	var request struct {
		Attempt  int             `json:"attempt"`
		Decision string          `json:"decision"`
		Value    json.RawMessage `json:"value"`
	}
	if !decodeRecovery(w, r, &request) {
		return
	}
	node, exists := engine.NodeFor(def, r.PathValue("node"))
	if !exists || !humanApprover(node, c.user) || run.Executor == c.user {
		s.recoveryError(w, store.ErrManagementForbidden)
		return
	}
	if node.Operator == "human.input" && request.Decision == "complete" && len(node.OutputSchema) > 0 {
		if err := contract.Validate(node.OutputSchema, request.Value); err != nil {
			writeJSON(w, 422, map[string]string{"error": err.Error()})
			return
		}
	}
	if err := s.store.DecideNode(r.Context(), c.realm, c.user, f.ID, run.ID, node, request.Attempt, request.Decision, request.Value); err != nil {
		s.recoveryError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"runId": run.ID, "nodeId": node.ID, "decision": request.Decision, "status": "recorded"})
}
func (s *Server) retryNode(w http.ResponseWriter, r *http.Request) {
	c, f, run, def, ok := s.recoveryContext(w, r)
	if !ok {
		return
	}
	if c.user != run.Executor {
		s.recoveryError(w, store.ErrManagementForbidden)
		return
	}
	var request struct {
		NodeID  string `json:"nodeId"`
		Attempt int    `json:"attempt"`
	}
	if !decodeRecovery(w, r, &request) {
		return
	}
	node, exists := engine.NodeFor(def, request.NodeID)
	if !exists || !engine.RetrySafe(node.Operator) || node.Retry == nil {
		s.recoveryError(w, store.ErrResumeConflict)
		return
	}
	if err := s.store.RetryNode(r.Context(), c.realm, c.user, f.ID, run.ID, node, request.Attempt, node.Retry.MaxAttempts); err != nil {
		s.recoveryError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"runId": run.ID, "nodeId": node.ID, "attempt": request.Attempt + 1, "status": "ready"})
}
func (s *Server) renewApproval(w http.ResponseWriter, r *http.Request) {
	c, f, run, def, ok := s.recoveryContext(w, r)
	if !ok {
		return
	}
	if c.user != run.Executor {
		s.recoveryError(w, store.ErrManagementForbidden)
		return
	}
	var request struct {
		Attempt int `json:"attempt"`
	}
	if !decodeRecovery(w, r, &request) {
		return
	}
	node, exists := engine.NodeFor(def, r.PathValue("node"))
	if !exists {
		s.recoveryError(w, store.ErrResumeConflict)
		return
	}
	if !run.Manual {
		identity, err := s.store.AutomationIdentity(r.Context(), c.realm, f.ID)
		if err != nil || identity.UserID != c.user {
			s.recoveryError(w, store.ErrManagementForbidden)
			return
		}
		c.roles = identity.Roles
		c.depts = []string{identity.DeptID}
	}
	identity := observability.Identity{Realm: c.realm, UserID: c.user, Roles: c.roles, ProjectID: f.ProjectID}
	if len(c.depts) > 0 {
		identity.DeptID = c.depts[0]
	}
	ctx := engine.WithIdentity(r.Context(), identity)
	for _, receipt := range run.Nodes {
		if receipt.NodeID != node.ID || receipt.Attempt != request.Attempt || receipt.Status != "waiting" {
			continue
		}
		approval, err := s.engine.CheckApprovalRenewal(ctx, node, receipt.Output)
		if err != nil {
			writeJSON(w, 409, map[string]string{"error": err.Error()})
			return
		}
		if err = s.store.RenewApproval(ctx, c.realm, c.user, f.ID, run.ID, node.ID, request.Attempt, approval); err != nil {
			s.recoveryError(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"runId": run.ID, "nodeId": node.ID, "status": "ready"})
		return
	}
	s.recoveryError(w, store.ErrResumeConflict)
}
func humanApprover(n domain.FlowNode, user string) bool {
	if n.Operator != "human.approval" && n.Operator != "human.input" {
		return false
	}
	users, _ := n.Config["approverUsers"].([]any)
	for _, v := range users {
		if v == user {
			return true
		}
	}
	return false
}

// Reviewers receive only the input and schema for their assigned waiting node.
// They cannot inspect unrelated source payloads or execute using their identity.
func (s *Server) waitingNodes(w http.ResponseWriter, r *http.Request) {
	c, _, run, def, ok := s.recoveryContext(w, r)
	if !ok {
		return
	}
	items := []any{}
	for _, receipt := range run.Nodes {
		node, exists := engine.NodeFor(def, receipt.NodeID)
		if exists && receipt.Status == "waiting" && (c.user == run.Executor || humanApprover(node, c.user)) {
			items = append(items, map[string]any{"nodeId": node.ID, "attempt": receipt.Attempt, "operator": node.Operator, "title": node.Config["title"], "input": receipt.Output, "outputSchema": node.OutputSchema, "canDecide": c.user != run.Executor && humanApprover(node, c.user), "renewableApproval": receipt.RenewableApproval, "recoveryReason": receipt.RecoveryReason, "executionRef": receipt.ExecutionRef})
		}
	}
	if c.user != run.Executor && len(items) == 0 {
		writeJSON(w, 404, map[string]string{"error": "waiting node not found"})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"runId": run.ID, "status": run.Status, "nodes": items})
}
