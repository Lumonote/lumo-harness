package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func (s *Server) executeManualRun(w http.ResponseWriter, r *http.Request, c caller, f *domain.Flow, version int, def *domain.Definition, input any) {
	key := r.Header.Get("Idempotency-Key")
	if len(key) > 200 || strings.IndexFunc(key, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("_.:-", c))
	}) >= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid Idempotency-Key"})
		return
	}
	requestKey := "key:" + key
	if key == "" {
		id, err := newFlowID()
		if err != nil {
			s.writeManagementError(w, err)
			return
		}
		requestKey = "generated:" + id
	}
	payload, err := json.Marshal(input)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid input"})
		return
	}
	run, started, err := s.store.StartManualRun(r.Context(), c.realm, c.user, f.ID, requestKey, version, payload)
	if errors.Is(err, store.ErrManualInputConflict) {
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
		return
	}
	if err != nil {
		s.writeManagementError(w, err)
		return
	}
	w.Header().Set("X-Lumo-Flow-Run", strconv.FormatInt(run.ID, 10))
	w.Header().Set("Location", fmt.Sprintf("/v1/flows/%s/runs/%d/result", f.ID, run.ID))
	if !started {
		s.writeManualRun(w, run)
		return
	}
	// Client disconnect is not cancellation. Bound execution independently and
	// finalize with a fresh context so a deadline cannot discard the receipt.
	executionCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), store.RunTimeout)
	defer cancel()
	dept := ""
	if len(c.depts) > 0 {
		dept = c.depts[0]
	}
	finished, err := s.engine.RunDurable(engine.WithIdentity(executionCtx, observability.Identity{Realm: c.realm, UserID: c.user, Roles: c.roles, ProjectID: f.ProjectID, DeptID: dept}), s.store, run, def, input)
	if err != nil {
		s.log.Error("finalize manual flow run", "run_id", run.ID, "err", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "execution outcome could not be recorded; inspect run before retry", "runId": run.ID})
		return
	}
	s.writeManualRun(w, finished)
}

func (s *Server) writeManualRun(w http.ResponseWriter, run store.ManualRun) {
	switch run.Status {
	case "running", "waiting":
		writeJSON(w, http.StatusAccepted, map[string]any{"runId": run.ID, "status": run.Status, "generation": run.Generation})
	case "succeeded":
		writeJSON(w, http.StatusOK, run.Output)
	default:
		writeJSON(w, http.StatusUnprocessableEntity, map[string]any{"runId": run.ID, "error": run.Error})
	}
}

func (s *Server) manualRunResult(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	f, err := s.store.GetFlow(r.Context(), r.PathValue("id"), c.realm)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "flow not found"})
		return
	}
	if _, ok := s.requireProjectMember(w, r, f.ProjectID, c); !ok {
		return
	}
	id, err := strconv.ParseInt(r.PathValue("run"), 10, 64)
	if err != nil || id < 1 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid run id"})
		return
	}
	run, err := s.store.RunExecution(r.Context(), c.realm, f.ID, id)
	if errors.Is(err, store.ErrNotFound) || err == nil && run.Executor != c.user {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "run not found"})
		return
	}
	if err != nil {
		s.writeManagementError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, run)
}
