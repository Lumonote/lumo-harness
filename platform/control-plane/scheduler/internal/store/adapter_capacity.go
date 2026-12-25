package store

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
)

const adapterCapacityDDL = `
ALTER TABLE scheduler_nodes ADD COLUMN IF NOT EXISTS adapter_limits TEXT NOT NULL DEFAULT '{}';
ALTER TABLE scheduler_tasks ADD COLUMN IF NOT EXISTS required_node_id TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS scheduler_adapter_admissions (
 task_id TEXT NOT NULL, attempt INTEGER NOT NULL, adapter_id TEXT NOT NULL,
 realm TEXT NOT NULL, node_id TEXT NOT NULL, admitted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(task_id,attempt,adapter_id)
);
CREATE INDEX IF NOT EXISTS scheduler_adapter_window ON scheduler_adapter_admissions(realm,node_id,adapter_id,admitted_at);
`

// The caller holds the node row lock. Quota admission, assignment and outbox
// write commit together, so neither replica races nor dispatch rollback leak slots.
func admitAdapterCapacity(ctx context.Context, tx pgx.Tx, task domain.Task, nodeID string, attempt int, raw string) error {
	var limits map[string]domain.AdapterLimit
	if json.Unmarshal([]byte(raw), &limits) != nil {
		return &domain.NoCapacityError{}
	}
	ids := make([]string, 0, len(limits))
	for id := range limits {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return len(ids[i]) > len(ids[j]) })
	required := map[string]bool{}
	for _, req := range task.Requires {
		if !strings.HasPrefix(req.Key, "adapter.") {
			continue
		}
		matched := ""
		for _, id := range ids {
			if req.Key == "adapter."+id || strings.HasPrefix(req.Key, "adapter."+id+".") {
				matched = id
				break
			}
		}
		if matched == "" {
			return &domain.NoCapacityError{}
		}
		required[matched] = true
	}
	var now time.Time
	if len(required) == 0 {
		return nil
	}
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return err
	}
	for _, id := range ids {
		if !required[id] {
			continue
		}
		limit := limits[id]
		if !now.Before(limit.ExpiresAt) || limit.ConcurrentSessions < 0 || limit.RequestsPerMinute < 0 || limit.ConcurrentSessions > 1000000 || limit.RequestsPerMinute > 1000000 {
			return &domain.NoCapacityError{}
		}
		var active, recent int
		if err := tx.QueryRow(ctx, `SELECT
   (SELECT count(*) FROM scheduler_adapter_admissions a JOIN scheduler_tasks t ON t.task_id=a.task_id AND t.attempt=a.attempt
     WHERE a.realm=$1 AND a.node_id=$2 AND a.adapter_id=$3 AND t.state IN ('PLACED','RUNNING','CANCELLING')),
   (SELECT count(*) FROM scheduler_adapter_admissions WHERE realm=$1 AND node_id=$2 AND adapter_id=$3 AND admitted_at>$4::timestamptz-interval '60 seconds')`, task.Realm, nodeID, id, now).Scan(&active, &recent); err != nil {
			return err
		}
		if (limit.ConcurrentSessions > 0 && active >= limit.ConcurrentSessions) || (limit.RequestsPerMinute > 0 && recent >= limit.RequestsPerMinute) {
			return &domain.NoCapacityError{}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO scheduler_adapter_admissions(task_id,attempt,adapter_id,realm,node_id,admitted_at) VALUES($1,$2,$3,$4,$5,$6)`, task.TaskID, attempt, id, task.Realm, nodeID, now); err != nil {
			return err
		}
	}
	return nil
}

type AdapterCapacity struct {
	NodeID             string     `json:"node_id"`
	AdapterID          string     `json:"adapter_id"`
	RequestsPerMinute  int        `json:"requests_per_minute"`
	ConcurrentSessions int        `json:"concurrent_sessions"`
	ActiveSessions     int        `json:"active_sessions"`
	RequestsLastMinute int        `json:"requests_last_minute"`
	ExpiresAt          time.Time  `json:"expires_at"`
	RetryAt            *time.Time `json:"retry_at,omitempty"`
	Ready              bool       `json:"ready"`
}

// AdapterCapacityStatus uses current authenticated directory data; stale PG
// snapshots must never advertise a revoked adapter as ready.
func (s *Store) AdapterCapacityStatus(ctx context.Context, realm string, nodes []domain.Node) ([]AdapterCapacity, error) {
	out := []AdapterCapacity{}
	for _, node := range nodes {
		if node.Realm != realm {
			continue
		}
		for id, limit := range node.AdapterLimits {
			row := AdapterCapacity{NodeID: node.NodeID, AdapterID: id, RequestsPerMinute: limit.RequestsPerMinute, ConcurrentSessions: limit.ConcurrentSessions, ExpiresAt: limit.ExpiresAt}
			var now time.Time
			var earliest *time.Time
			err := s.pool.QueryRow(ctx, `SELECT clock_timestamp(),
    (SELECT count(*) FROM scheduler_adapter_admissions a JOIN scheduler_tasks t ON t.task_id=a.task_id AND t.attempt=a.attempt WHERE a.realm=$1 AND a.node_id=$2 AND a.adapter_id=$3 AND t.state IN ('PLACED','RUNNING','CANCELLING')),
    (SELECT count(*) FROM scheduler_adapter_admissions WHERE realm=$1 AND node_id=$2 AND adapter_id=$3 AND admitted_at>clock_timestamp()-interval '60 seconds'),
    (SELECT min(admitted_at)+interval '60 seconds' FROM scheduler_adapter_admissions WHERE realm=$1 AND node_id=$2 AND adapter_id=$3 AND admitted_at>clock_timestamp()-interval '60 seconds')`, realm, node.NodeID, id).Scan(&now, &row.ActiveSessions, &row.RequestsLastMinute, &earliest)
			if err != nil {
				return nil, err
			}
			rpmReady := limit.RequestsPerMinute == 0 || row.RequestsLastMinute < limit.RequestsPerMinute
			if !rpmReady {
				row.RetryAt = earliest
			}
			row.Ready = now.Before(limit.ExpiresAt) && rpmReady && (limit.ConcurrentSessions == 0 || row.ActiveSessions < limit.ConcurrentSessions)
			out = append(out, row)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].NodeID == out[j].NodeID {
			return out[i].AdapterID < out[j].AdapterID
		}
		return out[i].NodeID < out[j].NodeID
	})
	return out, nil
}

// AdapterEligibleNodes removes known quota-blocked candidates before scoring.
// PlaceTask still rechecks under lock; this read only avoids starving a free
// alternative behind a permanently higher-scoring but rate-limited node.
func (s *Store) AdapterEligibleNodes(ctx context.Context, task domain.Task, nodes []domain.Node) ([]domain.Node, error) {
	hasAdapter := false
	for _, req := range task.Requires {
		if strings.HasPrefix(req.Key, "adapter.") {
			hasAdapter = true
			break
		}
	}
	if !hasAdapter {
		return nodes, nil
	}
	statuses, err := s.AdapterCapacityStatus(ctx, task.Realm, nodes)
	if err != nil {
		return nil, err
	}
	ready := map[[2]string]bool{}
	for _, status := range statuses {
		ready[[2]string{status.NodeID, status.AdapterID}] = status.Ready
	}
	out := make([]domain.Node, 0, len(nodes))
	for _, node := range nodes {
		allowed := true
		for _, req := range task.Requires {
			if !strings.HasPrefix(req.Key, "adapter.") {
				continue
			}
			matched := ""
			for id := range node.AdapterLimits {
				if len(id) > len(matched) && (req.Key == "adapter."+id || strings.HasPrefix(req.Key, "adapter."+id+".")) {
					matched = id
				}
			}
			if matched == "" || !ready[[2]string{node.NodeID, matched}] {
				allowed = false
				break
			}
		}
		if allowed {
			out = append(out, node)
		}
	}
	return out, nil
}
