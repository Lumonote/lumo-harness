package store

import "context"

type AutomationIssue struct {
	AutomationID string `json:"automationId"`
	ProjectID    string `json:"projectId"`
	ProjectName  string `json:"projectName"`
	FlowName     string `json:"flowName"`
	Spec         string `json:"spec"`
	Reason       string `json:"reason"`
}

// Scheduling failures precede a run and therefore cannot appear in the node
// inbox. Only current editors of active projects can act on these rules.
func (s *Store) AutomationIssues(ctx context.Context, realm, user, after string) ([]AutomationIssue, error) {
	rows, err := s.pool.Query(ctx, `SELECT a.automation_id,p.id,p.name,f.name,a.trigger_spec,c.last_error
 FROM project_automations a
 JOIN projects p ON p.id=a.project_id AND p.realm=$1 AND p.status='active'
 JOIN project_members m ON m.project_id=p.id AND m.user_id=$2 AND m.role IN ('owner','editor')
 JOIN flows f ON f.id=a.flow_ref AND f.project_id=p.id AND f.realm=p.realm AND f.status IN ('published','targeted')
 JOIN flow_cron_cursors c ON c.automation_id=a.automation_id AND c.realm=p.realm AND c.project_id=p.id
 WHERE a.enabled AND a.trigger_kind='cron' AND a.automation_id>$3
 AND c.spec=a.trigger_spec AND c.last_error<>''
 AND ((to_jsonb(a)->>'stop_at') IS NULL OR (to_jsonb(a)->>'stop_at')::timestamptz>now())
 AND COALESCE(to_jsonb(a)->>'notification_policy','attention')<>'none'
 ORDER BY a.automation_id LIMIT 51`, realm, user, after)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []AutomationIssue{}
	for rows.Next() {
		var item AutomationIssue
		if err = rows.Scan(&item.AutomationID, &item.ProjectID, &item.ProjectName, &item.FlowName, &item.Spec, &item.Reason); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}
