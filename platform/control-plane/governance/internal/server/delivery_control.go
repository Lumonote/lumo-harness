package server

import (
	"context"
	"time"

	"github.com/lumo-harness/platform/observability"
)

// The upper limit is a per-process operator budget. Congestion halves the
// window, never revoking in-flight leases. A complete window of successful
// responses while saturated recovers one lane at a time.
type deliveryWindow struct {
	maximum, current, successes int
	cooldown                    time.Time
}

func newDeliveryWindow(maximum int) deliveryWindow {
	if maximum == 0 {
		maximum = 4
	}
	return deliveryWindow{maximum: maximum, current: min(4, maximum)}
}

func (w *deliveryWindow) observe(success, busy bool, now time.Time) {
	if !success {
		if !now.Before(w.cooldown) {
			w.current = max(1, w.current/2)
			// Don't extend the window on every failure: uninterrupted
			// overload must still be able to shrink to a single lane.
			w.cooldown = now.Add(5 * time.Second)
		}
		w.successes = 0
		return
	}
	if !busy || now.Before(w.cooldown) {
		w.successes = 0
		return
	}
	if w.current >= w.maximum {
		return
	}
	w.successes++
	if w.successes >= w.current {
		w.current++
		w.successes = 0
	}
}

func (s *Server) deliveryNotifications(ctx context.Context, wake chan<- struct{}) {
	delay := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := s.store.ListenRunSchedules(ctx, wake)
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			delay = time.Second
		}
		observability.AddGaugeWithLabels("lumo_governance_delivery_listen_errors_total", 1, nil)
		s.log.Warn("delivery listener unavailable, polling remains active", "err", err, "retry_delay", delay)
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
			delay = min(30*time.Second, delay*2)
		}
	}
}

// Reconcile prior Scheduler decisions even while admission is gated or a
// project dispatch RPC is slow. Each batch commits independently. A full
// batch triggers an immediate refill, bounded bursts yield to online traffic.
func (s *Server) reconcilePlanRuns(ctx context.Context) {
	for ctx.Err() == nil {
		started := time.Now()
		var n int64
		var err error
		for range 8 {
			query, cancel := context.WithTimeout(ctx, 5*time.Second)
			n, err = s.store.ReconcilePlanRuns(query)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					s.log.Warn("reconcile project run placements", "err", err)
					observability.AddGaugeWithLabels("lumo_governance_reconcile_errors_total", 1, nil)
				}
				break
			}
			observability.AddGaugeWithLabels("lumo_governance_reconciled_runs_total", float64(n), nil)
			if n < 32 || time.Since(started) >= time.Second || ctx.Err() != nil {
				break
			}
		}
		observability.SetGauge("lumo_governance_reconcile_last_seconds", time.Since(started).Seconds())
		delay := 3 * time.Second
		if err == nil && n == 32 {
			delay = 200 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}
