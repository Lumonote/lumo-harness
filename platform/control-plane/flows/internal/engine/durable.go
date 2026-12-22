package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/store"
)

// DurableRecorder is shared by manual, scheduled, webhook and resumed runs.
// Every write is fenced by a run generation; old workers cannot commit results.
type DurableRecorder struct {
	Store             *store.Store
	RunID, Generation int64
}

func (m DurableRecorder) Snapshot(ctx context.Context) (map[string]NodeSnapshot, error) {
	rows, err := m.Store.NodeSnapshot(ctx, m.RunID, m.Generation)
	if err != nil {
		return nil, err
	}
	out := map[string]NodeSnapshot{}
	for _, row := range rows {
		if wait, ok := ctx.Value(recoveredAnswerKey{}).(store.AnswerWait); ok && row.NodeID == wait.NodeID && row.Status == "running" && row.Operator == "llm.answer" {
			// Keep the ledger running, and only lift the exact checkpoint
			// into the engine's ready set for this recovery generation.
			row.Status = "ready"
		}
		if row.Attempt >= out[row.NodeID].Attempt {
			out[row.NodeID] = NodeSnapshot{Status: row.Status, Output: row.Output, Attempt: row.Attempt}
		}
	}
	return out, nil
}
func (m DurableRecorder) Started(ctx context.Context, node domain.FlowNode) error {
	c, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := m.Store.CheckRunAuthority(c, m.RunID); err != nil {
		return err
	}
	if wait, ok := ctx.Value(recoveredAnswerKey{}).(store.AnswerWait); ok && wait.NodeID == node.ID {
		if node.Operator != "llm.answer" || node.Config["waitForCapacity"] != true {
			return store.ErrRunFinalized
		}
		return nil
	}
	return m.Store.StartNode(c, m.RunID, m.Generation, node.ID, node.Operator)
}
func (m DurableRecorder) Finished(ctx context.Context, node domain.FlowNode, output any, nodeErr error) error {
	c, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	status := "succeeded"
	switch {
	case errors.Is(nodeErr, ErrWaiting):
		status = "waiting"
	case errors.Is(nodeErr, ErrSkipped):
		status = "skipped"
	case errors.Is(nodeErr, ErrUnknown) || errors.Is(nodeErr, context.DeadlineExceeded) || errors.Is(nodeErr, context.Canceled):
		status = "unknown"
	case nodeErr != nil:
		status = "failed"
	}
	raw, err := json.Marshal(output)
	if err != nil {
		return err
	}
	return m.Store.FinishNode(c, m.RunID, m.Generation, node.ID, status, raw, nodeErr)
}

// RunDurable returns execution failures in the durable run. A returned error
// means persistence failed and the caller must inspect the run before recovery.
func (e *Engine) RunDurable(ctx context.Context, st *store.Store, run store.ManualRun, def *domain.Definition, input any) (store.ManualRun, error) {
	scope, _ := json.Marshal([]any{"flow-run", run.ID, run.FlowVersion})
	ctx = WithExecutionKey(ctx, string(scope))
	_, runErr := e.RunWithRecorder(ctx, def, input, DurableRecorder{Store: st, RunID: run.ID, Generation: run.Generation})
	status := "succeeded"
	if errors.Is(runErr, ErrWaiting) {
		status = "waiting"
	} else if runErr != nil {
		status = "failed"
	}
	c, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	finished, err := st.FinishRun(c, run.ID, run.Generation, status, runErr)
	if err != nil {
		return run, fmt.Errorf("finalize durable flow run: %w", err)
	}
	return finished, nil
}

func (m DurableRecorder) NodeContext(ctx context.Context, node domain.FlowNode) (context.Context, error) {
	automatic, realm, flow, executor, err := m.Store.AutomaticRun(ctx, m.RunID)
	if err != nil {
		return ctx, err
	}
	if !automatic {
		return ctx, nil
	}
	identity, err := m.Store.AutomationIdentity(ctx, realm, flow)
	if err != nil {
		return ctx, err
	}
	if identity.UserID != executor {
		return ctx, store.ErrManagementForbidden
	}
	if node.Operator == "llm.answer" {
		ctx = context.WithValue(ctx, answerAuthorityKey{}, m.answerAuthority(node, identity, flow))
		ctx = context.WithValue(ctx, answerRecorderKey{}, m)
	}
	return WithIdentity(ctx, identity), nil
}
