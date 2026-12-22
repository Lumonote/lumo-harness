package server

import (
	"errors"
	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
	"net/http"
	"strings"
)

func (s *Server) taskAccess(w http.ResponseWriter, r *http.Request, c caller, required string) (domain.DelegatedTask, bool) {
	task, err := s.store.GetDelegationTask(r.Context(), c.realm, r.PathValue("taskID"))
	if err != nil {
		s.respondStoreError(w, err)
		return domain.DelegatedTask{}, false
	}
	access := ""
	if isRealmAdmin(c) {
		access = "contributor"
	} else {
		access, err = s.store.TaskAccess(r.Context(), c.realm, task.ID, c.userID)
		if err != nil {
			s.respondStoreError(w, err)
			return domain.DelegatedTask{}, false
		}
	}
	if access == "" || (required == "contributor" && access != "contributor") {
		writeError(w, http.StatusForbidden, "forbidden", "task collaborator access required")
		return domain.DelegatedTask{}, false
	}
	if !s.requirePermission(r.Context(), w, c, actionDelegate, domain.PermissionResource{
		Kind: "task", ID: task.ID, ProjectID: task.ProjectID,
	}) {
		return domain.DelegatedTask{}, false
	}
	return task, true
}

func (s *Server) taskParticipant(w http.ResponseWriter, r *http.Request, c caller) (domain.DelegatedTask, bool) {
	return s.taskAccess(w, r, c, "contributor")
}

func (s *Server) taskViewer(w http.ResponseWriter, r *http.Request, c caller) (domain.DelegatedTask, bool) {
	return s.taskAccess(w, r, c, "viewer")
}

type taskTransitionRequest struct {
	Event string `json:"event"`
	// §24.7 组合验证闸门的事实（P6c，判据在 domain/coordinator.go）。
	//
	// 两个字段都是普通 bool，**缺省即 false 即整批打回**：不设三态、不设 omitempty。
	// 「没跑验证」与「验证没过」在判定上必须同归打回，否则漏填一个字段就等于静默放行；
	// 而三态会让这两种情形在日志里长得一样，运维分不出是漏填还是真没过。
	// 只有 `event == "complete"` 这条边读它们（IN_REVIEW → DONE）。
	ContractTestsPass bool `json:"contract_tests_pass"`
	SmokePass         bool `json:"smoke_pass"`
}

func (s *Server) transitionTask(w http.ResponseWriter, r *http.Request) {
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
	var req taskTransitionRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if requiresRequesterReview(strings.TrimSpace(req.Event)) {
		allowed, err := s.store.TaskActionAllowed(r.Context(), c.realm, task.ID, c.userID, "review", isRealmAdmin(c))
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		if !allowed {
			writeError(w, http.StatusForbidden, "forbidden", "task review authority required")
			return
		}
	} else if _, ok = s.taskParticipant(w, r, c); !ok {
		return
	}
	// The existing integration verdict and independently fetched CI evidence
	// are evaluated separately. A caller cannot submit the latter.
	task, err := s.store.TransitionWithCandidate(r.Context(), c.realm, r.PathValue("taskID"), strings.TrimSpace(req.Event), c.userID,
		domain.IntegrationGateFacts{ContractTestsPass: req.ContractTestsPass, SmokePass: req.SmokePass}, s.candidateApprovalReader(c, task.ID))
	if err != nil {
		if errors.Is(err, store.ErrLegacyTask) {
			writeError(w, http.StatusConflict, "legacy_task", err.Error())
			return
		}
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, task)
}
