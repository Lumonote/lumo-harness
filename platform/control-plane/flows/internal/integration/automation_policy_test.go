package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/lumo-harness/platform/flows/internal/store"
)

func TestAutomationStopBoundaryPreventsNewWork(t *testing.T) {
	st, pool := newScheduleStore(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `ALTER TABLE project_automations ADD COLUMN stop_at TIMESTAMPTZ`); err != nil {
		t.Fatal(err)
	}
	flow := publishFlow(t, st, "stop-policy")
	seedAutomation(t, pool, "cron-stop", "cron", "* * * * *", flow, true)
	seedAutomation(t, pool, "event-stop", "event", "ticket.opened", flow, true)
	now := time.Now().UTC()
	cursor := store.Cursor{AutomationID: "cron-stop", Realm: "r1", ProjectID: "p1", Spec: "* * * * *", LastFiredAt: now.Add(-2 * time.Minute), NextFireAt: now.Add(-time.Minute)}
	if err := st.UpsertCronCursor(ctx, cursor); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE project_automations SET stop_at=$1`, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	fires, err := st.ListCronAutomations(ctx)
	if err != nil || len(fires) != 1 {
		t.Fatalf("before cutoff: %+v %v", fires, err)
	}
	// A producer can read a due cursor before another request sets the cutoff.
	// The enqueue transaction must recheck the current rule.
	if _, err := pool.Exec(ctx, `UPDATE project_automations SET stop_at=$1`, now.Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	_, err = st.FireCronCursor(ctx, store.Fire{Cursor: cursor, Fired: cursor.NextFireAt, Next: now.Add(time.Minute), Now: now, Payload: json.RawMessage(`{}`)})
	if !errors.Is(err, store.ErrCursorAdvanced) {
		t.Fatalf("stopped cursor enqueued: %v", err)
	}
	if countRows(t, pool, `SELECT count(*) FROM flow_trigger_outbox`) != 0 {
		t.Fatal("stop boundary created an outbox event")
	}
	fires, err = st.ListCronAutomations(ctx)
	if err != nil || len(fires) != 0 {
		t.Fatalf("after cutoff: %+v %v", fires, err)
	}
	if err = st.EnqueueTrigger(ctx, "r1", "ticket.opened", json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	var event uint64
	if err = pool.QueryRow(ctx, `SELECT max(id) FROM flow_trigger_outbox`).Scan(&event); err != nil {
		t.Fatal(err)
	}
	bindings, err := st.PrepareTriggerBindings(ctx, event, "r1")
	if err != nil || len(bindings) != 0 {
		t.Fatalf("expired event subscription ran: %+v %v", bindings, err)
	}
	// Re-enabling a rule cannot cause a previously prepared empty snapshot to fan out.
	if _, err = pool.Exec(ctx, `UPDATE project_automations SET stop_at=NULL`); err != nil {
		t.Fatal(err)
	}
	bindings, err = st.PrepareTriggerBindings(ctx, event, "r1")
	if err != nil || len(bindings) != 0 {
		t.Fatalf("empty binding snapshot changed: %+v %v", bindings, err)
	}
	statuses, err := st.AutomationStatuses(ctx, "r1", "p1")
	if err != nil || len(statuses) != 2 {
		t.Fatalf("statuses: %+v %v", statuses, err)
	}
	statuses, err = st.AutomationStatuses(ctx, "another-realm", "p1")
	if err != nil || len(statuses) != 0 {
		t.Fatalf("cross-realm status leak: %+v %v", statuses, err)
	}
}
