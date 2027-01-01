package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"
)

func TestDeviceHandoffRetentionLimits(t *testing.T) {
	// Disabled and invalid configurations must never reach the database.
	for _, days := range []int{-1, 0, MaxHandoffRetentionDays + 1} {
		n, err := (&Store{}).ClearExpiredDeviceHandoffs(context.Background(), days)
		if n != 0 || days == 0 && err != nil || days != 0 && !errors.Is(err, ErrBadRequest) {
			t.Fatalf("%d days: %d, %v", days, n, err)
		}
	}
}

func TestDeviceHandoffRetentionReplayAndAudit(t *testing.T) {
	s := handoffTestStore(t)
	ctx := context.Background()
	call := func(node string, req HandoffRequest) HandoffResponse {
		t.Helper()
		owner := map[string]string{"a": "manager", "b": "employee"}[node]
		res, err := s.DeviceHandoff(ctx, "realm", owner, node, "", req)
		if err != nil {
			t.Fatalf("%s %s: %v", node, req.Action, err)
		}
		return res
	}
	type sample struct {
		req    HandoffRequest
		id     string
		status string
		clear  bool
	}
	var samples []sample
	for i, status := range []string{"completed", "failed", "cancelled", "rejected", "pending", "accepted", "completed"} {
		req := handoffSendRequest()
		req.RequestID = fmt.Sprintf("cdf3c21d-02c9-46d6-887d-%012x", i)
		req.Text = "私有内容：\n <A> & B"
		if status == "failed" {
			req.Kind = "task"
			req.Messages = nil
		}
		id := call("a", req).Item.ID
		switch status {
		case "accepted", "completed", "failed":
			call("b", HandoffRequest{Action: "accept", ID: id})
			if status != "accepted" {
				action := map[string]string{"completed": "complete", "failed": "fail"}[status]
				call("b", HandoffRequest{Action: action, ID: id, Result: "私有结果"})
			}
		case "rejected":
			call("b", HandoffRequest{Action: "reject", ID: id, Result: "私有原因"})
		case "cancelled":
			call("a", HandoffRequest{Action: "cancel", ID: id})
		}
		samples = append(samples, sample{req, id, status, i < 4})
	}
	// Simulate a recently completed old task and six stale records.
	_, err := s.pool.Exec(ctx, `UPDATE governance_device_handoffs SET created_at=now()-interval '60 days',
		updated_at=CASE WHEN id=$1 THEN now() ELSE now()-interval '31 days' END`, samples[len(samples)-1].id)
	if err != nil {
		t.Fatal(err)
	}
	countAudit := func() int {
		t.Helper()
		var count int
		if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM governance_auth_security_events WHERE detail->>'action' LIKE 'handoff_%'`).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	before := countAudit()
	// Simulate a second replica holding one row. Other work must not block.
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "SELECT id FROM governance_device_handoffs WHERE id=$1 FOR UPDATE", samples[0].id); err != nil {
		t.Fatal(err)
	}
	checkSweep := func(want int64) {
		t.Helper()
		batch, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if n, err := s.ClearExpiredDeviceHandoffs(batch, 30); err != nil || n != want {
			t.Fatalf("clear: %d, %v; want %d", n, err, want)
		}
	}
	checkSweep(3)
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	checkSweep(1)
	checkSweep(0)
	// A restart runs idempotent schema initialization again.
	if err := s.Init(ctx); err != nil {
		t.Fatal(err)
	}
	for _, sample := range samples {
		for _, item := range []*HandoffItem{
			call("a", sample.req).Item,
			call("b", HandoffRequest{Action: "get", ID: sample.id}).Item,
		} {
			if item.ID != sample.id || item.Status != sample.status {
				t.Fatalf("changed handoff identity or state: %+v", item)
			}
			if !sample.clear {
				if item.Title != sample.req.Title || item.Text != sample.req.Text || !slices.Equal(item.Messages, sample.req.Messages) ||
					(sample.status == "completed" && item.Result == "") {
					t.Fatalf("lost active or fresh content: %+v", item)
				}
				continue
			}
			if item.Title != handoffClearedTitle || item.Text != "" || len(item.Messages) > 0 || item.Result != "" ||
				time.Since(item.UpdatedAt) < 30*24*time.Hour {
				t.Fatalf("unexpected retained item: %+v", item)
			}
		}
		changed := sample.req
		changed.Text += "changed"
		if _, err := s.DeviceHandoff(ctx, "realm", "manager", "a", "", changed); !errors.Is(err, ErrConflict) {
			t.Fatalf("changed replay allowed: %v", err)
		}
	}
	if after := countAudit(); after != before || before == 0 {
		t.Fatalf("audit changed: %d => %d", before, after)
	}
}
