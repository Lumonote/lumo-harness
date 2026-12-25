package server_test

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/lumo-harness/platform/flows/internal/store"
)

func TestFlowInboxCurrentMembershipRealmAndCompletion(t *testing.T) {
	ts, pool, seed := newTestServer(t)
	seed("p", map[string]string{"author": "owner", "reviewer": "editor", "other": "editor", "reader": "viewer"})
	flow := publishDurableFlow(t, store.New(pool), "inbox", json.RawMessage(`{"nodes":[{"id":"review","operator":"human.approval","config":{"title":"Review report","approverUsers":["reviewer","reader"]}}],"edges":[]}`))
	response, body := do(t, "POST", ts.URL+"/v1/flows/"+flow.ID+"/run", `{"input":{}}`, auth("author", "r1", nil))
	if response.StatusCode != 202 {
		t.Fatalf("waiting run %d %s", response.StatusCode, body)
	}
	runID := response.Header.Get("X-Lumo-Flow-Run")
	for _, who := range []string{"reviewer", "author", "other", "reader"} {
		response, body = do(t, "GET", ts.URL+"/v1/workforce/flow-inbox", "", auth(who, "r1", nil))
		var page struct {
			Items []struct {
				FlowID   string `json:"flowId"`
				NodeID   string `json:"nodeId"`
				Category string `json:"category"`
			} `json:"items"`
		}
		if response.StatusCode != 200 || json.Unmarshal([]byte(body), &page) != nil {
			t.Fatalf("inbox %s %d %s", who, response.StatusCode, body)
		}
		if who == "reviewer" {
			if len(page.Items) != 1 || page.Items[0].FlowID != flow.ID || page.Items[0].NodeID != "review" || page.Items[0].Category != "approval" {
				t.Fatalf("reviewer inbox %s", body)
			}
		} else if len(page.Items) != 0 {
			t.Fatalf("unassigned or viewer saw action %s %s", who, body)
		}
	}
	response, body = do(t, "GET", ts.URL+"/v1/workforce/flow-inbox?cursor=0", "", auth("reviewer", "r1", nil))
	if response.StatusCode != 400 {
		t.Fatalf("invalid cursor %d %s", response.StatusCode, body)
	}
	response, body = do(t, "POST", fmt.Sprintf("%s/v1/flows/%s/runs/%s/nodes/review/decision", ts.URL, flow.ID, runID), `{"attempt":1,"decision":"approve"}`, auth("reviewer", "r1", nil))
	if response.StatusCode != 200 {
		t.Fatalf("decision %d %s", response.StatusCode, body)
	}
	response, body = do(t, "GET", ts.URL+"/v1/workforce/flow-inbox", "", auth("reviewer", "r1", nil))
	var page struct {
		Items []any `json:"items"`
	}
	if response.StatusCode != 200 || json.Unmarshal([]byte(body), &page) != nil || len(page.Items) != 0 {
		t.Fatalf("completed action still listed %d %s", response.StatusCode, body)
	}
}
