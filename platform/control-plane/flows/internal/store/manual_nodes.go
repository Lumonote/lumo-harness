package store

import (
	"context"
	"encoding/json"
)

// Legacy internal callers use generation one. After a resume these entry points
// are fenced out just like an old worker; production uses the unified ledger.
func (s *Store) StartManualNode(ctx context.Context, id int64, node, operator string) error {
	return s.StartNode(ctx, id, 1, node, operator)
}
func (s *Store) FinishManualNode(ctx context.Context, id int64, node, status string, output json.RawMessage, nodeErr error) error {
	return s.FinishNode(ctx, id, 1, node, status, output, nodeErr)
}
func (s *Store) FinishManualRun(ctx context.Context, id int64, runErr error) (ManualRun, error) {
	status := "succeeded"
	if runErr != nil {
		status = "failed"
	}
	return s.FinishRun(ctx, id, 1, status, runErr)
}
