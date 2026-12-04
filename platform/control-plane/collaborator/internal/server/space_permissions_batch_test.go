package server

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSpacePermissionBatchRequiresServiceCredential(t *testing.T) {
	s := New(nil, nil, nil, nil, slog.Default())
	s.ConfigureSpaceAuthorization("required-token")
	for _, token := range []string{"", "different-token"} {
		r := httptest.NewRequest(http.MethodPost, "/v1/runtime/spaces/permissions", strings.NewReader(`{"project_id":"p1","spaces":[]}`))
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("X-Lumo-Realm", "r1")
		r.Header.Set("X-Lumo-User", "alice")
		w := httptest.NewRecorder()
		s.Routes().ServeHTTP(w, r)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("untrusted service request: %d %s", w.Code, w.Body)
		}
	}
}
