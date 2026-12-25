package server

import (
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAgentHungRejectsUnboundedOrUnfencedReports(t *testing.T) {
	for _, body := range []string{`{}`, `{"task_id":"t","attempt":0,"last_activity":0}`, `{"task_id":"t","attempt":1,"last_activity":-1}`, `{"task_id":"t","attempt":1,"last_activity":0,"realm":"forged"}`, `{"task_id":"t","attempt":1,"last_activity":0} {}`, strings.Repeat(" ", 4097)} {
		req := httptest.NewRequest("POST", "/v1/nodes/n/agent-hung", strings.NewReader(body))
		req.SetPathValue("nodeId", "n")
		req.Header.Set("X-Lumo-Realm", "r")
		w := httptest.NewRecorder()
		(&Server{log: slog.New(slog.DiscardHandler)}).handleAgentHung(w, req)
		if w.Code != 400 {
			t.Fatalf("invalid report reached store: %d %s", w.Code, w.Body)
		}
	}
}
