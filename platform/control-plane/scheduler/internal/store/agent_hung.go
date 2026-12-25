package store

import "context"

// nowMS uses the database clock for lease and report comparisons.
const nowMS = `(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint`

const agentHungDDL = `CREATE TABLE IF NOT EXISTS scheduler_agent_hung (
 task_id TEXT NOT NULL, realm TEXT NOT NULL, attempt INTEGER NOT NULL,
 node_id TEXT NOT NULL, last_activity BIGINT NOT NULL, reported_at BIGINT NOT NULL,
 PRIMARY KEY(task_id, attempt)
);`

// Observations never release a slot or assert that a tool stopped. Only the
// exact assignment's terminal receipt may do so; a seeded successor gets a
// fresh task identity and the failed node is a hard anti-affinity constraint.
func (s *Store) RecordAgentHung(ctx context.Context, realm, taskID, nodeID string, attempt int, lastActivity int64) (bool, error) {
	tag, err := s.pool.Exec(ctx, `INSERT INTO scheduler_agent_hung(task_id,realm,attempt,node_id,last_activity,reported_at)
 SELECT task_id,realm,attempt,node_id,$5,`+nowMS+` FROM scheduler_tasks
 WHERE task_id=$1 AND realm=$2 AND node_id=$3 AND attempt=$4 AND state IN ('PLACED','RUNNING','CANCELLING')
 ON CONFLICT(task_id,attempt) DO NOTHING`, taskID, realm, nodeID, attempt, lastActivity)
	return tag.RowsAffected() > 0, err
}
