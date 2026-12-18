package store

import (
	"context"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

type humanWorkload struct {
	tags                []string
	active              int
	confidence, quality float64
}

func outcomeScores(count int, quality *float64) (float64, float64) {
	if quality == nil {
		return 0, 0.5
	}
	return min(float64(count)/5, 1), *quality
}

// Fetch tags, historical match signals and occupancy for all people in one
// snapshot. In particular use the same realm-wide worker predicate as the
// reservation, retry and dispatch transactions. Agent work must not consume
// a person's slot merely because they own the agent. Grant checks remain
// project-specific and are made separately for each person.
func (s *Store) humanWorkloads(ctx context.Context, realm string, users []domain.User) (map[string]humanWorkload, error) {
	result := make(map[string]humanWorkload, len(users))
	if len(users) == 0 {
		return result, nil
	}
	ids := make([]string, len(users))
	for i, u := range users {
		ids[i] = "user:" + u.ID
	}
	rows, err := s.pool.Query(ctx, `WITH occupancy AS (`+leasedWorkerLoad+`),
	  outcomes AS (
	    SELECT worker_id,count(*) AS samples,
	      avg(CASE WHEN outcome IN ('ACCEPTED','FIRST_PASS') THEN 1.0 ELSE 0.0 END) AS quality
	    FROM governance_dispatch_outcomes WHERE realm=$1 AND worker_id=ANY($2) GROUP BY worker_id
	  ), tags AS (
	    SELECT 'user:'||user_id AS worker_id, array_agg(tag ORDER BY tag) AS labels
	    FROM governance_user_tags WHERE realm=$1 AND 'user:'||user_id=ANY($2) GROUP BY user_id
	  )
	  SELECT p.worker_id,t.labels,coalesce(w.count,0),coalesce(o.samples,0),o.quality
	  FROM unnest($2::text[]) AS p(worker_id)
	  LEFT JOIN occupancy w USING(worker_id)
	  LEFT JOIN outcomes o USING(worker_id)
	  LEFT JOIN tags t USING(worker_id)`, realm, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var facts humanWorkload
		var samples int
		var quality *float64
		if err := rows.Scan(&id, &facts.tags, &facts.active, &samples, &quality); err != nil {
			return nil, err
		}
		facts.confidence, facts.quality = outcomeScores(samples, quality)
		result[id] = facts
	}
	return result, rows.Err()
}
