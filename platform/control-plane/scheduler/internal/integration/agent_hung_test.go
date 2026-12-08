package integration_test

import (
	"context"
	"testing"
)

func TestHungObservationFencesAssignmentWithoutReleasingExecution(t *testing.T) {
	st := newStore(t)
	ctx := context.Background()
	if _, err := st.Pool().Exec(ctx, `TRUNCATE scheduler_agent_hung`); err != nil {
		t.Fatal(err)
	}
	insertMigratable(t, st, "hung", "cluster", "RUNNING", "node", 2, `[]`)
	for _, test := range []struct {
		realm, node string
		attempt     int
		want        bool
	}{{"other", "node", 2, false}, {"r1", "other", 2, false}, {"r1", "node", 1, false}, {"r1", "node", 2, true}, {"r1", "node", 2, false}} {
		got, err := st.RecordAgentHung(ctx, test.realm, "hung", test.node, test.attempt, 1234)
		if err != nil || got != test.want {
			t.Fatalf("observation %v: %v %v", test, got, err)
		}
	}
	var state, node string
	var attempt int
	if err := st.Pool().QueryRow(ctx, `SELECT state,node_id,attempt FROM scheduler_tasks WHERE task_id='hung'`).Scan(&state, &node, &attempt); err != nil {
		t.Fatal(err)
	}
	if state != "RUNNING" || node != "node" || attempt != 2 {
		t.Fatalf("observation changed execution: %s %s %d", state, node, attempt)
	}
}
