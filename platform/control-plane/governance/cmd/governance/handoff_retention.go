package main

import (
	"context"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/lumo-harness/platform/governance/internal/store"
)

func handoffRetentionDays(raw string) (int, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, nil
	}
	days, err := strconv.Atoi(raw)
	if err != nil || days < 0 || days > store.MaxHandoffRetentionDays {
		return 0, fmt.Errorf("LUMO_DESKTOP_HANDOFF_RETENTION_DAYS must be between 0 and %d", store.MaxHandoffRetentionDays)
	}
	return days, nil
}

// Sweep immediately at startup, then hourly. Drain large backlogs in separate
// transactions, releasing locks between batches. Only counts enter the logs.
func runHandoffRetention(ctx context.Context, days int, clearBatch func(context.Context, int) (int64, error), log *slog.Logger) {
	next := time.NewTimer(0)
	defer next.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-next.C:
		}
		batch, cancel := context.WithTimeout(ctx, 30*time.Second)
		count, err := clearBatch(batch, days)
		cancel()
		switch {
		case ctx.Err() != nil:
			return
		case err != nil:
			log.Warn("handoff retention sweep failed, retrying in one minute", "err", err)
			next.Reset(time.Minute)
		case count > 0:
			log.Info("cleared expired handoff content", "records", count, "retention_days", days)
			next.Reset(time.Second)
		default:
			next.Reset(time.Hour)
		}
	}
}
