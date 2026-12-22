package engine

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/store"
)

// RecoverAnswerWaits uses one worker per replica. A checkpoint is eligible
// only after the original timer's grace period. No generic flow replay or
// manual-resume endpoint is involved.
func (e *Engine) RecoverAnswerWaits(ctx context.Context, st *store.Store, log *slog.Logger) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			run, err := e.RecoverAnswerWait(ctx, st)
			if err != nil {
				log.Warn("capacity checkpoint recovery failed", "run_id", run.ID, "err", err)
			} else if run.ID != 0 {
				log.Info("capacity checkpoint recovery finished", "run_id", run.ID, "generation", run.Generation, "status", run.Status)
			}
		}
	}
}

func (e *Engine) RecoverAnswerWait(ctx context.Context, st *store.Store) (store.ManualRun, error) {
	if e.runtime.Capacity.Mode != "auto" {
		return store.ManualRun{}, nil
	}
	c, err := st.ClaimAnswerWait(ctx)
	if err != nil || c == nil {
		return store.ManualRun{}, err
	}
	original, cancel := context.WithDeadline(ctx, c.Wait.Deadline)
	defer cancel()
	original = WithWakeTrace(original, domain.WakeTrace(c.Run.TriggerID))
	original = context.WithValue(original, recoveredAnswerKey{}, c.Wait)
	var def domain.Definition
	if err = json.Unmarshal(c.Definition, &def); err != nil {
		return st.FinishRun(ctx, c.Run.ID, c.Run.Generation, "failed", store.ErrResumeConflict)
	}
	return e.RunDurable(original, st, c.Run, &def, c.Input)
}
