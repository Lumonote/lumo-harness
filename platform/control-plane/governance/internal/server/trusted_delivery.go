package server

import (
	"net/http"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func (s *Server) registerTrustedDeliveryRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/tasks/{taskID}/runs/{runID}/trusted-delivery", s.trustedDelivery)
	mux.HandleFunc("GET /v1/tasks/{taskID}/runs/{runID}/trusted-delivery/evidence", s.deliveryEvidenceChoices)
	mux.HandleFunc("PUT /v1/tasks/{taskID}/runs/{runID}/trusted-delivery/prepare", s.prepareHumanDelivery)
	mux.HandleFunc("PUT /v1/tasks/{taskID}/runs/{runID}/trusted-delivery/device-prepare", s.prepareDeviceDelivery)
	mux.HandleFunc("PUT /v1/tasks/{taskID}/runs/{runID}/trusted-delivery/result", s.submitHumanDelivery)
	mux.HandleFunc("POST /v1/tasks/{taskID}/runs/{runID}/trusted-delivery/review", s.reviewTrustedDelivery)
	mux.HandleFunc("POST /v1/tasks/{taskID}/runs/{runID}/trusted-delivery/resolution", s.resolveDeliveryEffects)
	runtime := observability.RequireControlPlaneToken(s.cfg.ControlPlaneToken)
	mux.Handle("PUT /v1/runtime/task-runs/{runID}/trusted-delivery/prepare", runtime(http.HandlerFunc(s.prepareRuntimeDelivery)))
	mux.Handle("PUT /v1/runtime/task-runs/{runID}/trusted-delivery/result", runtime(http.HandlerFunc(s.submitRuntimeDelivery)))
	mux.Handle("PUT /v1/runtime/task-runs/{runID}/trusted-delivery/effects/{effectID}", runtime(http.HandlerFunc(s.deliveryEffect)))
}

func (s *Server) trustedDelivery(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok {
		return
	}
	if _, ok = s.taskViewer(w, r, c); !ok {
		return
	}
	out, err := s.store.GetTrustedDelivery(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, out)
}
func (s *Server) prepareHumanDelivery(w http.ResponseWriter, r *http.Request) {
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
	var req store.PrepareTrustedDeliveryRequest
	if !decodeRunReview(w, r, &req) {
		return
	}
	if req.Kind != "" && req.Kind != "human" {
		writeError(w, 400, "bad_request", "human delivery kind required")
		return
	}
	req.Kind = "human"
	out, err := s.store.PrepareTrustedDelivery(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), c.userID, req, false)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}
func (s *Server) submitHumanDelivery(w http.ResponseWriter, r *http.Request) {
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
	var req store.SubmitTrustedDeliveryRequest
	if !decodeRunReview(w, r, &req, 4<<20) {
		return
	}
	out, err := s.store.SubmitTrustedDelivery(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), c.userID, req, false)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}
func (s *Server) reviewTrustedDelivery(w http.ResponseWriter, r *http.Request) {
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
	var req domain.TrustedDeliveryReview
	if !decodeRunReview(w, r, &req) {
		return
	}
	out, err := s.store.ReviewTrustedDelivery(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), c.userID, req)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}
func (s *Server) runtimeDeliveryIdentity(w http.ResponseWriter, r *http.Request) (string, string, bool) {
	if !s.requireCluster(w) {
		return "", "", false
	}
	realm := r.Header.Get("X-Lumo-Realm")
	if realm == "" {
		writeError(w, 401, "missing_realm", "X-Lumo-Realm required")
		return "", "", false
	}
	run, err := s.store.GetTaskRun(r.Context(), realm, r.PathValue("runID"))
	if err != nil {
		s.respondStoreError(w, err)
		return "", "", false
	}
	return realm, run.TaskID, true
}
func (s *Server) prepareRuntimeDelivery(w http.ResponseWriter, r *http.Request) {
	realm, taskID, ok := s.runtimeDeliveryIdentity(w, r)
	if !ok {
		return
	}
	var req store.PrepareTrustedDeliveryRequest
	if !decodeRunReview(w, r, &req) {
		return
	}
	if req.Kind != "agent" && req.Kind != "device" {
		writeError(w, 400, "bad_request", "runtime delivery requires agent or device kind")
		return
	}
	out, err := s.store.PrepareTrustedDelivery(r.Context(), realm, taskID, r.PathValue("runID"), "runtime", req, true)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}
func (s *Server) submitRuntimeDelivery(w http.ResponseWriter, r *http.Request) {
	realm, taskID, ok := s.runtimeDeliveryIdentity(w, r)
	if !ok {
		return
	}
	var req store.SubmitTrustedDeliveryRequest
	if !decodeRunReview(w, r, &req, 4<<20) {
		return
	}
	out, err := s.store.SubmitTrustedDelivery(r.Context(), realm, taskID, r.PathValue("runID"), "runtime", req, true)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}
func (s *Server) deliveryEffect(w http.ResponseWriter, r *http.Request) {
	realm, taskID, ok := s.runtimeDeliveryIdentity(w, r)
	if !ok {
		return
	}
	var req domain.DeliveryEffect
	if !decodeRunReview(w, r, &req) {
		return
	}
	if req.ID != "" && req.ID != r.PathValue("effectID") {
		writeError(w, 400, "bad_request", "effect identity differs")
		return
	}
	req.ID = r.PathValue("effectID")
	if err := s.store.RecordDeliveryEffect(r.Context(), realm, taskID, r.PathValue("runID"), req); err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"recorded": true})
}

func (s *Server) prepareDeviceDelivery(w http.ResponseWriter, r *http.Request) {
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
	var req store.PrepareTrustedDeliveryRequest
	if !decodeRunReview(w, r, &req) {
		return
	}
	req.Kind = "device"
	out, err := s.store.PrepareTrustedDelivery(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), c.userID, req, false)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}

func (s *Server) resolveDeliveryEffects(w http.ResponseWriter, r *http.Request) {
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
	var req domain.DeliveryEffectResolution
	if !decodeRunReview(w, r, &req) {
		return
	}
	out, err := s.store.ResolveDeliveryEffects(r.Context(), c.realm, r.PathValue("taskID"), r.PathValue("runID"), c.userID, req)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}
