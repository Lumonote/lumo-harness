package integration_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/lumo-harness/platform/flows/internal/store"
)

func TestAutomationInboxCurrentAuthorityPolicyAndPagination(t *testing.T) {
	st, pool := newScheduleStore(t)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `ALTER TABLE projects ADD COLUMN name TEXT NOT NULL DEFAULT 'Project';
 ALTER TABLE project_automations ADD COLUMN stop_at TIMESTAMPTZ;
 ALTER TABLE project_automations ADD COLUMN notification_policy TEXT NOT NULL DEFAULT 'attention';
 CREATE TABLE project_members(project_id TEXT NOT NULL,user_id TEXT NOT NULL,role TEXT NOT NULL,PRIMARY KEY(project_id,user_id));
 INSERT INTO project_members VALUES ('p1','editor','editor'),('p1','reader','viewer')`)
	if err != nil {
		t.Fatal(err)
	}
	flow := publishFlow(t, st, "automation-inbox")
	seed := func(id string) {
		t.Helper()
		seedAutomation(t, pool, id, "cron", "70 9 * * *", flow, true)
		if err := st.UpsertCronCursor(ctx, store.Cursor{AutomationID: id, Realm: "r1", ProjectID: "p1", Spec: "70 9 * * *", NextFireAt: time.Now(), LastError: "minute out of range"}); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 55; i++ {
		seed(fmt.Sprintf("issue-%02d", i))
	}
	for _, id := range []string{"disabled", "stopped", "silent", "corrected"} {
		seed(id)
	}
	_, err = pool.Exec(ctx, `UPDATE project_automations SET enabled=false WHERE automation_id='disabled';
 UPDATE project_automations SET stop_at=now()-interval '1 second' WHERE automation_id='stopped';
 UPDATE project_automations SET notification_policy='none' WHERE automation_id='silent';
 UPDATE project_automations SET trigger_spec='0 9 * * *' WHERE automation_id='corrected'`)
	if err != nil {
		t.Fatal(err)
	}
	items, err := st.AutomationIssues(ctx, "r1", "editor", "")
	if err != nil || len(items) != 51 || items[0].AutomationID != "issue-00" || items[50].AutomationID != "issue-50" {
		t.Fatalf("first bounded page: %+v %v", items, err)
	}
	items, err = st.AutomationIssues(ctx, "r1", "editor", items[49].AutomationID)
	if err != nil || len(items) != 5 || items[0].AutomationID != "issue-50" {
		t.Fatalf("next page: %+v %v", items, err)
	}
	for _, scope := range [][2]string{{"r2", "editor"}, {"r1", "reader"}, {"r1", "outsider"}} {
		items, err = st.AutomationIssues(ctx, scope[0], scope[1], "")
		if err != nil || len(items) != 0 {
			t.Fatalf("unauthorized issue disclosure %v: %+v %v", scope, items, err)
		}
	}
	if _, err = pool.Exec(ctx, `UPDATE project_members SET role='viewer' WHERE user_id='editor'`); err != nil {
		t.Fatal(err)
	}
	items, err = st.AutomationIssues(ctx, "r1", "editor", "")
	if err != nil || len(items) != 0 {
		t.Fatalf("revoked editor retained issues: %+v %v", items, err)
	}
}
