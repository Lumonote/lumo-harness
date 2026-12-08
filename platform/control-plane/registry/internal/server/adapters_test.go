package server_test

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/lumo-harness/platform/registry/internal/server"
)

func TestAdapterReportRejectsInvalidDataBeforeStorage(t *testing.T) {
	h := server.New(nil, nil, nil)
	valid := `{"realm":"team","node_id":"node-a","manifest":{"id":"custom","version":"1","protocol":"acp","acpVersions":[1],"capabilities":{"codeEdit":true}}}`
	for _, tc := range []struct {
		body, realm string
		want        int
	}{
		{`{}`, "", 400},
		{valid + `{}`, "", 400},
		{valid, "other", 403},
		{`{"realm":"team","node_id":"node-a","manifest":{"id":"custom","version":"1","protocol":"acp","acpVersions":[1],"capabilities":{"arbitrary":true}}}`, "team", 400},
	} {
		req := httptest.NewRequest(http.MethodPost, "/v1/adapters", bytes.NewBufferString(tc.body))
		req.Header.Set("X-Lumo-Realm", tc.realm)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Fatalf("status = %d, want %d: %s", w.Code, tc.want, w.Body.String())
		}
	}
}
