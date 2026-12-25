package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
)

type flowInboxEntry struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Category  string `json:"category"`
	FlowID    string `json:"flowId"`
	FlowName  string `json:"flowName"`
	ProjectID string `json:"projectId"`
	RunID     int64  `json:"runId"`
	NodeID    string `json:"nodeId"`
	Attempt   int    `json:"attempt"`
	Revision  string `json:"revision"`
	Reason    string `json:"reason"`
}

func (s *Server) flowInbox(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	var after int64
	for key, values := range r.URL.Query() {
		if key != "cursor" || len(values) != 1 {
			writeJSON(w, 400, map[string]string{"error": "invalid inbox filter"})
			return
		}
	}
	if raw := r.URL.Query().Get("cursor"); raw != "" {
		var err error
		after, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || after < 1 {
			writeJSON(w, 400, map[string]string{"error": "invalid inbox cursor"})
			return
		}
	}
	runs, err := s.store.FlowInboxRuns(r.Context(), c.realm, c.user, after)
	if err != nil {
		s.recoveryError(w, err)
		return
	}
	next := ""
	if len(runs) > 50 {
		runs = runs[:50]
		next = strconv.FormatInt(runs[49].ID, 10)
	}
	items := []flowInboxEntry{}
	for _, candidate := range runs {
		run, e := s.store.RunExecution(r.Context(), c.realm, candidate.FlowID, candidate.ID)
		if e != nil {
			s.recoveryError(w, e)
			return
		}
		role, active, e := s.store.ManagementProjectRole(r.Context(), candidate.ProjectID, c.realm, c.user)
		if e != nil {
			s.recoveryError(w, e)
			return
		}
		if !active || (role != "owner" && role != "editor") {
			continue
		}
		entries, err := flowInboxEntries(candidate, run, c.user)
		if err != nil {
			s.recoveryError(w, err)
			return
		}
		items = append(items, entries...)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": next})
}

// Project only latest actionable nodes from the frozen execution definition.
func flowInboxEntries(candidate store.FlowInboxRun, run store.RunExecution, user string) ([]flowInboxEntry, error) {
	items := []flowInboxEntry{}
	if run.Status != "waiting" && run.Status != "failed" {
		return items, nil
	}
	var def domain.Definition
	if err := json.Unmarshal(run.Definition, &def); err != nil {
		return nil, err
	}
	latest := map[string]store.ManualNodeAttempt{}
	for _, receipt := range run.Nodes {
		if latest[receipt.NodeID].Attempt < receipt.Attempt {
			latest[receipt.NodeID] = receipt
		}
	}
	for _, receipt := range run.Nodes {
		if latest[receipt.NodeID].Attempt != receipt.Attempt {
			continue
		}
		node, exists := engine.NodeFor(&def, receipt.NodeID)
		if !exists {
			continue
		}
		category, reason := "", ""
		if receipt.Status == "waiting" && user != run.Executor && humanApprover(node, user) {
			category = "approval"
			reason = "你是此步骤指定的独立复核人"
			if node.Operator == "human.input" {
				category = "input"
				reason = "此步骤需要你补充材料后继续"
			}
		}
		if user == run.Executor && (receipt.Status == "failed" || receipt.RenewableApproval) {
			category = "recovery"
			reason = "此步骤失败，请查看原因与允许的恢复操作"
			if receipt.RenewableApproval {
				reason = "原审批已过期，请重新申请审批后继续"
			}
		}
		if user == run.Executor && (receipt.Status == "unknown" || receipt.RecoveryReason == "compensation_investigation_required") {
			category = "effect"
			reason = "请核对原外部操作的结果，再决定恢复方式"
		}
		if category == "" {
			continue
		}
		title, _ := node.Config["title"].(string)
		if title == "" {
			title = node.ID
		}
		id := fmt.Sprintf("flow:%s:%d:%s", candidate.FlowID, run.ID, node.ID)
		raw, _ := json.Marshal([]any{id, receipt.Attempt, receipt.Status, run.Generation, receipt.RecoveryReason})
		digest := sha256.Sum256(raw)
		items = append(items, flowInboxEntry{ID: id, Title: title, Category: category, FlowID: candidate.FlowID, FlowName: candidate.FlowName, ProjectID: candidate.ProjectID, RunID: run.ID, NodeID: node.ID, Attempt: receipt.Attempt, Revision: hex.EncodeToString(digest[:]), Reason: reason})
	}
	return items, nil
}
