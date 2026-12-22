package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestRuntimeQuestionHTTPRejectsBrowserAndApproval(t *testing.T) {
	st, _ := receiptHTTPStore(t)
	s, err := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), ControlPlaneToken: "runtime-only"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	s.Register(mux)
	for _, token := range []string{"", "wrong", "runtime-only"} {
		req := httptest.NewRequest(http.MethodPost, "/v1/runtime/task-runs/run/questions", strings.NewReader(`{"action":"approve","run_id":"run","allow":true}`))
		req.Header.Set("X-Lumo-Realm", "r1")
		req.Header.Set("X-Lumo-User", "u1")
		req.Header.Set("X-Lumo-Roles", "operator")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if token == "runtime-only" {
			if w.Code != http.StatusBadRequest || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal(w.Code, w.Body)
			}
		} else if w.Code != http.StatusUnauthorized && w.Code != http.StatusForbidden {
			t.Fatal("user identity reached runtime handler", w.Code, w.Body)
		}
	}
}
