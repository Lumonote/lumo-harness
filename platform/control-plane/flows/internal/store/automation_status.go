package store

import (
	"context"
	"time"
)

// Scheduling summaries contain no node inputs, outputs, or error bodies. Those
// remain behind the existing per-execution result authorization.
type AutomationStatus struct {
	AutomationID string     `json:"automationId"`
	FlowID       string     `json:"flowId"`
	FlowName     string     `json:"flowName"`
	FlowStatus   string     `json:"flowStatus"`
	NextFireAt   *time.Time `json:"nextFireAt,omitempty"`
	LastError    string     `json:"lastError,omitempty"`
	RunID        *int64     `json:"runId,omitempty"`
	RunStatus    string     `json:"runStatus,omitempty"`
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	FinishedAt   *time.Time `json:"finishedAt,omitempty"`
}

func (s *Store) AutomationStatuses(ctx context.Context, realm, projectID string) ([]AutomationStatus, error) {
	rows, err := s.pool.Query(ctx, `SELECT a.automation_id,a.flow_ref,COALESCE(f.name,''),COALESCE(f.status,''),
 CASE WHEN a.enabled AND p.status='active' AND f.status IN ('published','targeted') AND c.last_error='' AND c.spec=a.trigger_spec
   AND ((to_jsonb(a)->>'stop_at') IS NULL OR c.next_fire_at < (to_jsonb(a)->>'stop_at')::timestamptz) THEN c.next_fire_at END,
 COALESCE(c.last_error,''),r.id,COALESCE(r.status,''),r.started_at,r.finished_at
 FROM project_automations a JOIN projects p ON p.id=a.project_id AND p.realm=$1
 LEFT JOIN flows f ON f.id=a.flow_ref AND f.project_id=p.id AND f.realm=p.realm AND f.status IN ('published','targeted','deprecated')
 LEFT JOIN flow_cron_cursors c ON c.automation_id=a.automation_id AND c.realm=p.realm AND c.project_id=p.id AND f.id IS NOT NULL
 LEFT JOIN LATERAL (SELECT id,status,started_at,finished_at FROM flow_runs
   WHERE automation_id=a.automation_id AND flow_id=f.id ORDER BY id DESC LIMIT 1) r ON true
 WHERE a.project_id=$2 ORDER BY a.automation_id`, realm, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AutomationStatus{}
	for rows.Next() {
		var item AutomationStatus
		if err = rows.Scan(&item.AutomationID, &item.FlowID, &item.FlowName, &item.FlowStatus, &item.NextFireAt, &item.LastError, &item.RunID, &item.RunStatus, &item.StartedAt, &item.FinishedAt); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}
