package store

import "context"

// RuntimeDevice is a service-only projection of an authenticated outbound
// command channel. Desktop devices do not expose a subagent-host HTTP server.
type RuntimeDevice struct {
	NodeID             string   `json:"node_id"`
	Realm              string   `json:"realm"`
	ClusterID          string   `json:"cluster_id"`
	WorkerID           string   `json:"worker_id"`
	Capacity           int      `json:"capacity"`
	Capabilities       []string `json:"capabilities"`
	Residency          string   `json:"residency,omitempty"`
	SchedulingEligible bool     `json:"scheduling_eligible"`
}

// RuntimeDevices includes live but draining/reconciling channels for liveness
// accounting. Only an ONLINE, policy-converged channel may accept new work.
// The directory deliberately ignores user-declared host capabilities: its
// execution protocol is execute_task, not the subagent HTTP protocol.
func (s *Store) RuntimeDevices(ctx context.Context) ([]RuntimeDevice, error) {
	// desktop-agent currently accepts one execute_task at a time. Registered
	// machine capacity must not overstate that concrete execution limit.
	rows, err := s.pool.Query(ctx, `SELECT n.id,n.realm,n.cluster_id,'user:'||n.owner_user_id,LEAST(n.capacity,1),n.residency,
	  n.status='ONLINE' AND n.scheduling_eligible AND d.revision>0
	    AND d.applied_revision=d.revision AND d.report_error='' AND d.task_runner_ready
	FROM governance_desktop_nodes n
	JOIN governance_users u ON u.realm=n.realm AND u.id=n.owner_user_id
	JOIN governance_device_connections d ON d.realm=n.realm AND d.node_id=n.id
	WHERE u.status='active' AND n.status IN ('ONLINE','DRAINING','PENDING_ACTIVATION')
	  AND n.last_seen_at >= now()-interval '30 seconds'
	  AND d.connection_id<>'' AND d.connection_expires>now() AND d.certificate_expires>now()
	ORDER BY n.realm,n.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	nodes := make([]RuntimeDevice, 0)
	for rows.Next() {
		var n RuntimeDevice
		if err := rows.Scan(&n.NodeID, &n.Realm, &n.ClusterID, &n.WorkerID, &n.Capacity, &n.Residency, &n.SchedulingEligible); err != nil {
			return nil, err
		}
		n.Capabilities = []string{"desktop-task"}
		nodes = append(nodes, n)
	}
	return nodes, rows.Err()
}
