package server

import (
	"net/http"

	"github.com/lumo-harness/platform/observability"
)

// Execution reports and fleet discovery share the control-plane service
// identity boundary; browser/user routes must not bypass this middleware.
func (s *Server) registerRuntimeExecutionRoutes(mux *http.ServeMux) {
	requireToken := observability.RequireControlPlaneToken(s.cfg.ControlPlaneToken)
	mux.Handle("PUT /v1/runtime/task-runs/{runID}/result", requireToken(http.HandlerFunc(s.runtimeTaskResult)))
	mux.Handle("GET /v1/runtime/task-runs/{runID}/progress", requireToken(http.HandlerFunc(s.runtimeTaskProgress)))
	mux.Handle("PUT /v1/runtime/task-runs/{runID}/progress", requireToken(http.HandlerFunc(s.runtimeTaskProgress)))
	mux.Handle("POST /v1/runtime/task-runs/{runID}/questions", requireToken(http.HandlerFunc(s.runtimeQuestion)))
	mux.Handle("GET /v1/runtime/workers/{workerID}/nodes", requireToken(http.HandlerFunc(s.workerNodes)))
	mux.Handle("GET /v1/runtime/devices", requireToken(http.HandlerFunc(s.runtimeDevices)))
}
