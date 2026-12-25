package store

import (
	"context"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
)

// IsDesktopPlacement classifies the durable execution, including offline or
// draining devices that no longer appear in placement candidates. It does not
// authorize new work or declare a task stopped.
func (s *Store) IsDesktopPlacement(ctx context.Context, placement domain.Placement) (bool, error) {
	var device bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM scheduler_tasks t JOIN scheduler_nodes n ON n.node_id=t.node_id AND n.realm=t.realm
	 WHERE t.task_id=$1 AND t.realm=$2 AND t.node_id=$3 AND t.attempt=$4
	 AND t.worker_id LIKE 'user:%' AND n.capabilities::jsonb ? 'desktop-task')`,
		placement.TaskID, placement.Realm, placement.NodeID, placement.Attempt).Scan(&device)
	return device, err
}

// RequestDeviceStop queues an asynchronous gateway delivery. REQUESTED remains
// truthful until a real device receipt; CANCELLING still occupies its slot.
func (s *Store) RequestDeviceStop(ctx context.Context, taskID string, attempt int, command domain.ControlCommand) (domain.Placement, error) {
	return s.requestStop(ctx, taskID, command, attempt, true)
}
