package store

import (
	"context"
)

type FlowInboxRun struct {
	ID                          int64
	FlowID, FlowName, ProjectID string
}

// Restrict the candidate set by realm and CURRENT actionable membership before
// loading frozen nodes. Reviewers' task assignment is checked by the server.
func (s *Store) FlowInboxRuns(ctx context.Context, realm, user string, after int64) ([]FlowInboxRun, error) {
	rows, err := s.pool.Query(ctx, `SELECT r.id,f.id,f.name,f.project_id FROM flow_runs r
 JOIN flows f ON f.id=r.flow_id JOIN projects p ON p.id=f.project_id AND p.realm=f.realm
 JOIN project_members m ON m.project_id=p.id AND m.user_id=$2 AND m.role IN ('owner','editor')
 WHERE f.realm=$1 AND p.status='active' AND f.status IN ('published','targeted')
 AND r.ledger_version=1 AND r.status IN ('waiting','failed') AND r.id>$3
 ORDER BY r.id LIMIT 51`, realm, user, after)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []FlowInboxRun{}
	for rows.Next() {
		var item FlowInboxRun
		if err = rows.Scan(&item.ID, &item.FlowID, &item.FlowName, &item.ProjectID); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}
