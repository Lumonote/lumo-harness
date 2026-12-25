package store

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
)

// SyncNodeSnapshot mirrors the capacity metadata selected from an external
// catalog (Nacos) into the local transaction-side slot table. Placement is
// planned from the catalog, while the final slot gate is deliberately kept in
// PG; syncing the selected snapshot closes that boundary without making PG a
// second source of node liveness.
func (s *Store) SyncNodeSnapshot(ctx context.Context, n domain.Node) error {
	caps, err := json.Marshal(n.Capabilities)
	if err != nil {
		return fmt.Errorf("scheduler: 序列化节点能力失败: %w", err)
	}
	limits, err := json.Marshal(n.AdapterLimits)
	if err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `
		INSERT INTO scheduler_nodes (node_id, realm, cluster_id, capacity, capabilities, residency, control_url, registered_at, last_seen_at, adapter_limits)
		VALUES ($1, $2, $3, $4, $5, $6, $7, `+nowMS+`, `+nowMS+`, $8)
		ON CONFLICT (node_id) DO UPDATE SET
			realm = EXCLUDED.realm, cluster_id = EXCLUDED.cluster_id, capacity = EXCLUDED.capacity,
			capabilities = EXCLUDED.capabilities, residency = EXCLUDED.residency,
			control_url = EXCLUDED.control_url, adapter_limits = EXCLUDED.adapter_limits,
			registered_at = EXCLUDED.registered_at, last_seen_at = EXCLUDED.last_seen_at
		WHERE (NOT (scheduler_nodes.capabilities::jsonb ? 'desktop-task') AND NOT (EXCLUDED.capabilities::jsonb ? 'desktop-task'))
		   OR (scheduler_nodes.realm=EXCLUDED.realm AND scheduler_nodes.capabilities::jsonb ? 'desktop-task' AND EXCLUDED.capabilities::jsonb ? 'desktop-task')`,
		n.NodeID, n.Realm, n.ClusterID, n.Capacity, string(caps), n.Residency, n.ControlURL, string(limits))
	if err != nil {
		return fmt.Errorf("scheduler: 同步节点快照失败: %w", err)
	}
	if tag.RowsAffected() != 1 {
		return fmt.Errorf("scheduler: device snapshot conflicts with an existing node identity")
	}
	return nil
}
