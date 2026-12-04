package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/observability"
)

type templateParameter struct {
	Name     string `json:"name"`
	Label    string `json:"label"`
	Type     string `json:"type"`
	Required bool   `json:"required"`
}
type flowTemplate struct {
	ID          string              `json:"id"`
	Version     int                 `json:"version"`
	Name        string              `json:"name"`
	Description string              `json:"description"`
	Parameters  []templateParameter `json:"parameters"`
}

var businessTemplates = []flowTemplate{
	{ID: "parallel-review-write", Version: 1, Name: "并行检索、复核与写入", Description: "并行查询两份知识来源，合并结果，经独立人工复核后调用连接器。", Parameters: []templateParameter{{"leftQuery", "第一项检索", "string", true}, {"rightQuery", "第二项检索", "string", true}, {"connectorId", "连接器 ID", "string", true}, {"operation", "操作名", "string", true}, {"approverUsers", "复核人用户 ID", "string[]", true}}},
	{ID: "approval-delegation", Version: 1, Name: "人工复核后委派", Description: "独立复核通过后，在当前项目创建指定执行人的委派。", Parameters: []templateParameter{{"assigneeWorkerId", "执行人 Worker ID", "string", true}, {"intent", "任务目标", "string", true}, {"approverUsers", "复核人用户 ID", "string[]", true}}},
}

func (s *Server) draftCaller(w http.ResponseWriter, r *http.Request) (caller, bool) {
	c, ok := s.authenticate(w, r)
	if !ok {
		return c, false
	}
	role, active, err := s.store.ManagementProjectRole(r.Context(), r.PathValue("pid"), c.realm, c.user)
	if err != nil || !active || role != domain.RoleOwner && role != domain.RoleEditor {
		s.recoveryError(w, store.ErrManagementForbidden)
		return c, false
	}
	return c, true
}
func (s *Server) listFlowTemplates(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.draftCaller(w, r); !ok {
		return
	}
	writeJSON(w, 200, map[string]any{"templates": businessTemplates})
}
func (s *Server) flowFromTemplate(w http.ResponseWriter, r *http.Request) {
	c, ok := s.draftCaller(w, r)
	if !ok {
		return
	}
	var request struct {
		TemplateID string         `json:"templateId"`
		Name       string         `json:"name"`
		Parameters map[string]any `json:"parameters"`
	}
	if !decodeRecovery(w, r, &request) {
		return
	}
	var template *flowTemplate
	for i := range businessTemplates {
		if businessTemplates[i].ID == request.TemplateID {
			template = &businessTemplates[i]
			break
		}
	}
	if template == nil {
		writeJSON(w, 404, map[string]string{"error": "flow template not found"})
		return
	}
	if len(request.Parameters) != len(template.Parameters) {
		writeJSON(w, 400, map[string]string{"error": "exact template parameters required"})
		return
	}
	for _, p := range template.Parameters {
		switch p.Type {
		case "string":
			value, ok := request.Parameters[p.Name].(string)
			if !ok || strings.TrimSpace(value) == "" || len(value) > 8000 {
				writeJSON(w, 400, map[string]string{"error": "invalid parameter: " + p.Name})
				return
			}
		case "string[]":
			values, ok := request.Parameters[p.Name].([]any)
			if !ok || len(values) == 0 || len(values) > 50 {
				writeJSON(w, 400, map[string]string{"error": "invalid parameter: " + p.Name})
				return
			}
			for _, v := range values {
				u, ok := v.(string)
				if !ok || strings.TrimSpace(u) == "" || u == c.user {
					writeJSON(w, 400, map[string]string{"error": "independent approver user IDs required"})
					return
				}
			}
		}
	}
	p := request.Parameters
	approve := domain.FlowNode{ID: "review", Operator: "human.approval", Config: map[string]any{"title": "复核执行计划", "approverUsers": p["approverUsers"]}}
	def := domain.Definition{}
	switch template.ID {
	case "parallel-review-write":
		def.Parallelism = 2
		def.Nodes = []domain.FlowNode{{ID: "left", Operator: "knowledge.query", Config: map[string]any{"text": p["leftQuery"]}}, {ID: "right", Operator: "knowledge.query", Config: map[string]any{"text": p["rightQuery"]}}, {ID: "combine", Operator: "join", InputMapping: map[string]domain.InputBinding{"left": {Source: "left"}, "right": {Source: "right"}}}, approve, {ID: "write", Operator: "connector.invoke", Config: map[string]any{"connectorId": p["connectorId"], "operation": p["operation"]}, InputMapping: map[string]domain.InputBinding{"left": {Source: "combine", Path: "/left"}, "right": {Source: "combine", Path: "/right"}}}}
		def.Edges = []domain.FlowEdge{{From: "left", To: "combine"}, {From: "right", To: "combine"}, {From: "combine", To: "review"}, {From: "review", To: "write"}}
	case "approval-delegation":
		def.Nodes = []domain.FlowNode{approve, {ID: "delegate", Operator: "delegation.create", Config: map[string]any{"projectId": r.PathValue("pid"), "assigneeWorkerId": p["assigneeWorkerId"], "intent": p["intent"]}, InputMapping: map[string]domain.InputBinding{"input": {Source: "input"}}}}
		def.Edges = []domain.FlowEdge{{From: "review", To: "delegate"}}
	}
	raw, _ := json.Marshal(def)
	s.persistCandidate(w, r, c, request.Name, raw, map[string]any{"kind": "template", "id": template.ID, "version": template.Version})
}
func (s *Server) generateFlow(w http.ResponseWriter, r *http.Request) {
	c, ok := s.draftCaller(w, r)
	if !ok {
		return
	}
	var request struct {
		Name        string `json:"name"`
		Instruction string `json:"instruction"`
		Model       string `json:"model"`
	}
	if !decodeRecovery(w, r, &request) {
		return
	}
	if strings.TrimSpace(request.Name) == "" || utf8.RuneCountInString(request.Name) > 160 || strings.TrimSpace(request.Instruction) == "" || len(request.Instruction) > 32000 || strings.TrimSpace(request.Model) == "" || len(request.Model) > 200 {
		writeJSON(w, 400, map[string]string{"error": "bounded name, instruction and registered model alias are required"})
		return
	}
	if len(c.roles) == 0 {
		writeJSON(w, 403, map[string]string{"error": "current execution roles required for model budget authorization"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	identity := observability.Identity{Realm: c.realm, UserID: c.user, ProjectID: r.PathValue("pid"), Roles: c.roles}
	if len(c.depts) > 0 {
		identity.DeptID = c.depts[0]
	}
	candidate, err := s.engine.GenerateDefinition(engine.WithIdentity(ctx, identity), request.Model, request.Instruction, r.PathValue("pid"))
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": err.Error()})
		return
	}
	s.persistCandidate(w, r.WithContext(ctx), c, request.Name, candidate, map[string]any{"kind": "generated", "model": request.Model})
}
func (s *Server) persistCandidate(w http.ResponseWriter, r *http.Request, c caller, name string, candidate []byte, source map[string]any) {
	if strings.TrimSpace(name) == "" || utf8.RuneCountInString(name) > 160 {
		writeJSON(w, 400, map[string]string{"error": "name must contain 1..160 characters"})
		return
	}
	raw, def, err := s.parseDefinition(candidate)
	if err == nil {
		err = validateDraftTargets(def, r.PathValue("pid"), c.user)
	}
	if err != nil {
		writeJSON(w, 422, map[string]string{"error": "invalid draft definition: " + err.Error()})
		return
	}
	preview := s.engine.PreviewDefinition(def, nil, false)
	id, err := newFlowID()
	if err != nil {
		s.recoveryError(w, err)
		return
	}
	provenance, _ := json.Marshal(source)
	flow, err := s.store.CreateSourcedDraft(r.Context(), id, r.PathValue("pid"), c.realm, strings.TrimSpace(name), c.user, raw, provenance)
	if err != nil {
		s.recoveryError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 201, map[string]any{"flow": flow, "definition": def, "preview": preview, "source": source})
}
func validateDraftTargets(def *domain.Definition, project, user string) error {
	for _, node := range def.Nodes {
		for _, key := range []string{"realm", "user", "userId", "user_id", "roles", "role", "headers", "authorization", "token", "approvalId", "idempotencyKey", "compensates", "endpoint", "baseURL"} {
			if _, ok := node.Config[key]; ok {
				return fmt.Errorf("node %s config cannot set trusted runtime field %s", node.ID, key)
			}
		}
		required := []string{}
		switch node.Operator {
		case "connector.invoke", "tool.invoke", "connector.compensate":
			required = []string{"connectorId", "operation"}
		case "knowledge.query", "kb.query":
			required = []string{"text"}
		case "llm.chat", "llm.answer":
			required = []string{"model"}
		case "delegation.create":
			required = []string{"projectId", "assigneeWorkerId", "intent"}
		case "decisions.consolidate":
			required = []string{"projectId"}
		case "human.approval", "human.input":
			for _, v := range node.Config["approverUsers"].([]any) {
				if v == user {
					return fmt.Errorf("generated approval must be independent of its author")
				}
			}
		}
		for _, key := range required {
			v, _ := node.Config[key].(string)
			if strings.TrimSpace(v) == "" {
				return fmt.Errorf("node %s requires config.%s", node.ID, key)
			}
		}
		if p, ok := node.Config["projectId"]; ok && p != project {
			return fmt.Errorf("node %s project must match current project", node.ID)
		}
		if node.Subflow != nil {
			if err := validateDraftTargets(node.Subflow, project, user); err != nil {
				return err
			}
		}
	}
	return nil
}
