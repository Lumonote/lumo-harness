package server_test

import (
	"encoding/json"
	"testing"
)

func TestAutomationPolicyRoundTripAndLegacyUpdate(t *testing.T) {
	ts := newTestServer(t)
	id := createProject(t, ts, "owner", "realm", "Schedules")
	base := ts.URL + "/v1/projects/" + id + "/automations"
	resp, out := do(t, "POST", base, `{"automationId":"weekly","triggerKind":"cron","triggerSpec":"CRON_TZ=Asia/Shanghai 0 9 * * 1","flowRef":"flow","enabled":true,"stopAt":"2099-01-01T00:00:00Z","notificationPolicy":"all"}`, auth("owner", "realm"))
	if resp.StatusCode != 201 {
		t.Fatalf("create: %d %s", resp.StatusCode, out)
	}
	resp, out = do(t, "PATCH", base+"/weekly", `{"expectedRevision":1,"triggerKind":"cron","triggerSpec":"CRON_TZ=Asia/Shanghai 0 10 * * 1","flowRef":"flow","enabled":false}`, auth("owner", "realm"))
	if resp.StatusCode != 200 {
		t.Fatalf("legacy patch: %d %s", resp.StatusCode, out)
	}
	var row map[string]any
	if err := json.Unmarshal([]byte(out), &row); err != nil {
		t.Fatal(err)
	}
	if row["stopAt"] != "2099-01-01T00:00:00Z" || row["notificationPolicy"] != "all" {
		t.Fatalf("legacy update dropped policy: %s", out)
	}
	resp, out = do(t, "PATCH", base+"/weekly", `{"expectedRevision":2,"triggerKind":"cron","triggerSpec":"CRON_TZ=Asia/Shanghai 0 10 * * 1","flowRef":"flow","enabled":true,"stopAt":null,"notificationPolicy":"none"}`, auth("owner", "realm"))
	if resp.StatusCode != 200 {
		t.Fatalf("policy update: %d %s", resp.StatusCode, out)
	}
	row = map[string]any{}
	if err := json.Unmarshal([]byte(out), &row); err != nil {
		t.Fatal(err)
	}
	if row["stopAt"] != nil || row["notificationPolicy"] != "none" {
		t.Fatalf("explicit policy was not applied: %s", out)
	}
}
