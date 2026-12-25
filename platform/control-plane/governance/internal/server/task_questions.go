package server

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func (s *Server) taskQuestions(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) {
		return
	}
	taskID := r.PathValue("taskID")
	for k, values := range r.URL.Query() {
		if r.Method != http.MethodGet || k != "cursor" || len(values) != 1 || len(values[0]) > 1024 {
			writeError(w, http.StatusBadRequest, "invalid_filter", "only a single cursor is supported")
			return
		}
	}
	if r.Method == http.MethodPost {
		var cmd domain.QuestionCommand
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&cmd) != nil || decoder.Decode(new(any)) != io.EOF || !cmd.Valid() {
			writeError(w, http.StatusBadRequest, "invalid_question", "请检查问题内容、操作编号与运行版本")
			return
		}
		if cmd.User != c.userID || cmd.Realm != c.realm {
			writeError(w, http.StatusConflict, "scope_changed", "当前账号已变化，请刷新问题")
			return
		}
		if _, ok := s.taskParticipant(w, r, c); !ok {
			return
		}
		if cmd.IsExecutionAction() && !s.requireExecutionReporter(w, r, c) {
			return
		}
		result, err := s.store.ActOnQuestion(r.Context(), c.realm, taskID, c.userID, cmd)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, result)
		return
	}
	var project string
	if taskID != "" {
		task, ok := s.taskParticipant(w, r, c)
		if !ok {
			return
		}
		project = task.ProjectID
	}
	// Evaluate external policy outside the storage transaction. Never grant a
	// more permissive operation when the policy service is unavailable.
	access, err := s.taskPageAccess(r.Context(), c)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	execution := map[string]bool{}
	canReport := func(project, task string) (bool, error) {
		if allowed, known := execution[task]; known {
			return allowed, nil
		}
		decision, err := s.permissionDecision(r.Context(), c, actionExecutionUpdate, domain.PermissionResource{
			Realm: c.realm, Kind: "task", ID: task, ProjectID: project,
		})
		if err != nil {
			return false, err
		}
		execution[task] = decision.Allowed
		return decision.Allowed, nil
	}
	cursor := r.URL.Query().Get("cursor")
	for {
		page, err := s.store.QuestionPage(r.Context(), c.realm, c.userID, taskID, cursor)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		if page.CanAsk {
			page.CanAsk, err = canReport(project, taskID)
			if err != nil {
				s.respondStoreError(w, err)
				return
			}
		}
		allowedTasks := map[string]bool{}
		visible := page.Items[:0]
		for _, q := range page.Items {
			allowed, known := allowedTasks[q.TaskID]
			if !known {
				allowed, err = access(q.ProjectID, q.TaskID)
				if err != nil {
					s.respondStoreError(w, err)
					return
				}
				allowedTasks[q.TaskID] = allowed
			}
			if !allowed {
				continue
			}
			if q.AskedBy == c.userID && len(q.Actions) > 0 {
				can, err := canReport(q.ProjectID, q.TaskID)
				if err != nil {
					s.respondStoreError(w, err)
					return
				}
				if !can {
					q.Actions = []string{}
				}
			}
			visible = append(visible, q)
		}
		// A workforce cursor includes a row ID and timestamp. Never return
		// these for an item hidden by an additional OPA decision.
		if page.NextCursor != "" && len(visible) != len(page.Items) {
			if len(visible) == 0 {
				cursor = page.NextCursor
				continue
			}
			page.NextCursor, err = store.QuestionCursor(c.realm, c.userID, taskID, visible[len(visible)-1])
			if err != nil {
				s.respondStoreError(w, err)
				return
			}
		}
		page.Items = visible
		writeJSON(w, http.StatusOK, page)
		return
	}
}
