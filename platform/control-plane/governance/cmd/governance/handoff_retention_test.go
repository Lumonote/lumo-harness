package main

import (
	"context"
	"log/slog"
	"testing"
	"time"
)

func TestHandoffRetentionDays(t *testing.T) {
	for raw, want := range map[string]int{"": 0, "  ": 0, "0": 0, "1": 1, " 30 ": 30, "3650": 3650} {
		if days, err := handoffRetentionDays(raw); days != want || err != nil {
			t.Errorf("%q => %d, %v; want %d", raw, days, err, want)
		}
	}
	for _, raw := range []string{"-1", "1.5", "3651", "30d", "99999999999999999999"} {
		if _, err := handoffRetentionDays(raw); err == nil {
			t.Errorf("accepted invalid value %q", raw)
		}
	}
}

func TestHandoffRetentionStartsImmediatelyAndStopsWithServer(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	calls := 0
	runHandoffRetention(ctx, 7, func(batch context.Context, days int) (int64, error) {
		calls++
		if _, bounded := batch.Deadline(); days != 7 || !bounded || batch.Err() != nil {
			t.Fatalf("bad sweep context or retention %d", days)
		}
		if calls == 1 {
			return 256, nil
		}
		cancel()
		return 0, nil
	}, slog.Default())
	if calls != 2 || ctx.Err() != context.Canceled {
		t.Fatalf("expected startup and backlog sweeps, got %d: %v", calls, ctx.Err())
	}
}
