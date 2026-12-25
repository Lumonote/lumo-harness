package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/scheduler/internal/dispatch"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
)

// PlaceTask 把任务放到指定节点：fencing 校验 + 槽位闸 + attempt 单飞 + outbox 同事务。
//
// 幂等语义：任务已有活跃 attempt 时返回既有放置，不产生第二次派发；
// 失败或已完成的普通任务（或仅 PENDING）开启 attempt+1；已取消的 task_id
// 保留终态，重新执行需要新身份，防止迟到的提交重试复活取消任务。
// attempt 单飞由任务锁（新任务还没有行可锁，见 placementAdmissionSQL）+ 任务行的
// FOR UPDATE + 状态检查保证——task_id 是主键，每任务只有一行，无需 spec §4
// 初稿设想的唯一部分索引。放置之间不全局串行：不同任务、不同节点的放置并发进行。
func (s *Store) PlaceTask(ctx context.Context, lease *domain.Lease, task domain.Task, nodeID string) (domain.Placement, error) {
	if !domain.ValidRequiredNodeID(task.RequiredNodeID) || (task.RequiredNodeID != "" && task.RequiredNodeID != nodeID) {
		return domain.Placement{}, &domain.NoCapacityError{}
	}
	tx, err := s.beginWork(ctx)
	if err != nil {
		return domain.Placement{}, fmt.Errorf("scheduler: 开启事务失败: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := checkPlacementFencing(ctx, tx, lease, task.TaskID); err != nil {
		return domain.Placement{}, err
	}

	// attempt 单飞判定
	var prevState string
	var prevNode *string
	var prevAttempt int
	var prevRealm string
	var prevWorker string
	var prevProject string
	var prevToken int64
	var prevAssigned, prevRequiredNode string
	err = tx.QueryRow(ctx, `
			SELECT state, realm, node_id, attempt, fencing_token, worker_id, project_id,assigned_cluster_id,required_node_id FROM scheduler_tasks
		WHERE task_id = $1 FOR UPDATE`, task.TaskID).
		Scan(&prevState, &prevRealm, &prevNode, &prevAttempt, &prevToken, &prevWorker, &prevProject, &prevAssigned, &prevRequiredNode)
	if err == nil && (prevRealm != task.Realm || prevWorker != task.WorkerID || prevProject != task.ProjectID || prevRequiredNode != task.RequiredNodeID) {
		return domain.Placement{}, ErrTaskIdentityConflict
	}
	// Governed tasks use a fresh task_id for each immutable business Run.
	// Re-delivering its outbox must not start a new execution after completion.
	if err == nil && (domain.TaskState(prevState).Active() || domain.TaskState(prevState) == domain.StateAborted || (task.WorkerID != "" && domain.TaskState(prevState).Terminal()) || (task.FromPending && domain.TaskState(prevState) != domain.StatePending)) {
		if err := tx.Commit(ctx); err != nil {
			return domain.Placement{}, fmt.Errorf("scheduler: 提交幂等返回失败: %w", err)
		}
		p := domain.Placement{TaskID: task.TaskID, Realm: task.Realm, Attempt: prevAttempt,
			State: domain.TaskState(prevState), FencingToken: prevToken, AssignedClusterID: prevAssigned}
		if prevNode != nil {
			p.NodeID = *prevNode
		}
		return p, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return domain.Placement{}, fmt.Errorf("scheduler: 查询任务失败: %w", err)
	}
	var capacity int
	var assignedCluster, adapterJSON string
	if err := tx.QueryRow(ctx, `SELECT capacity,cluster_id,adapter_limits FROM scheduler_nodes WHERE node_id=$1 AND realm=$2 FOR UPDATE`, nodeID, task.Realm).Scan(&capacity, &assignedCluster, &adapterJSON); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return domain.Placement{}, &domain.NoCapacityError{}
		}
		return domain.Placement{}, err
	}
	var active int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM scheduler_tasks WHERE node_id=$1 AND state IN ('PLACED','RUNNING','CANCELLING')`, nodeID).Scan(&active); err != nil {
		return domain.Placement{}, err
	}
	if active >= capacity {
		return domain.Placement{}, &domain.NoCapacityError{}
	}
	if (lease.Scope != "" && assignedCluster != lease.Scope) || (task.ClusterID != "" && task.ClusterID != assignedCluster) {
		return domain.Placement{}, &domain.NoCapacityError{}
	}
	attempt := 1
	if err == nil {
		attempt = prevAttempt + 1 // 终态或 PENDING：开启新 attempt
	}

	if err := admitAdapterCapacity(ctx, tx, task, nodeID, attempt, adapterJSON); err != nil {
		return domain.Placement{}, err
	}
	requiresJSON, err := json.Marshal(task.Requires)
	if err != nil {
		return domain.Placement{}, fmt.Errorf("scheduler: 序列化 requires 失败: %w", err)
	}
	avoidNodesJSON, err := json.Marshal(task.AvoidNodes)
	if err != nil {
		return domain.Placement{}, fmt.Errorf("scheduler: 序列化反亲和节点失败: %w", err)
	}
	preferredJSON, err := json.Marshal(task.PreferredClusters)
	if err != nil {
		return domain.Placement{}, fmt.Errorf("scheduler: 序列化集群偏好失败: %w", err)
	}
	queue, weight := normalizedQueue(task)
	if _, err := tx.Exec(ctx, `
		INSERT INTO scheduler_tasks
			(task_id, realm, cluster_id, requires, priority, residency, deadline_ms, queue, weight, avoid_nodes,
			 state, attempt, node_id, fencing_token, created_at, updated_at, worker_id, project_id,
			 preferred_clusters, requested_cluster_id, assigned_cluster_id, next_check_at, pending_reason, required_node_id)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PLACED', $11, $12, $13, `+nowMS+`, `+nowMS+`,
			$14, $15, $16, $3, $17, 0, '', $18)
		ON CONFLICT (task_id) DO UPDATE SET
			state = 'PLACED', attempt = $11, node_id = $12, fencing_token = $13,
			requires = $4, residency = $6, deadline_ms = $7, queue = $8, weight = $9, avoid_nodes = $10,
			worker_id = $14, project_id = $15, preferred_clusters = $16, cluster_id = $3, priority = $5,
			requested_cluster_id = CASE WHEN scheduler_tasks.requested_cluster_id = '' THEN EXCLUDED.requested_cluster_id
				ELSE scheduler_tasks.requested_cluster_id END,
			assigned_cluster_id = EXCLUDED.assigned_cluster_id, next_check_at = 0, pending_reason = '',
			updated_at = EXCLUDED.updated_at`,
		task.TaskID, task.Realm, task.ClusterID, string(requiresJSON), task.Priority,
		task.Residency, task.DeadlineMS, queue, weight, string(avoidNodesJSON), attempt, nodeID,
		lease.FencingToken, task.WorkerID, task.ProjectID, string(preferredJSON), assignedCluster, task.RequiredNodeID); err != nil {
		return domain.Placement{}, fmt.Errorf("scheduler: 写任务失败: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO scheduler_task_attempts
			(task_id, attempt, realm, cluster_id, node_id, state, fencing_token, updated_at, assigned_cluster_id)
		VALUES ($1,$2,$3,$4,$5,'PLACED',$6,`+nowMS+`,$7)
		ON CONFLICT (task_id, attempt) DO UPDATE SET node_id = EXCLUDED.node_id,
			state = EXCLUDED.state, fencing_token = EXCLUDED.fencing_token, updated_at = EXCLUDED.updated_at,
			assigned_cluster_id = EXCLUDED.assigned_cluster_id`,
		task.TaskID, attempt, task.Realm, task.ClusterID, nodeID, lease.FencingToken, assignedCluster); err != nil {
		return domain.Placement{}, fmt.Errorf("scheduler: 写 attempt 失败: %w", err)
	}

	if err := s.sink.WriteInto(ctx, tx, dispatch.Envelope{
		TaskID:     task.TaskID,
		Attempt:    attempt,
		NodeID:     nodeID,
		Realm:      task.Realm,
		WorkerID:   task.WorkerID,
		ProjectID:  task.ProjectID,
		ClusterID:  task.ClusterID,
		Priority:   task.Priority,
		Requires:   task.Requires,
		DeadlineMS: task.DeadlineMS, Queue: queue, Weight: weight, AvoidNodes: task.AvoidNodes,
	}); err != nil {
		return domain.Placement{}, fmt.Errorf("scheduler: 写派发失败: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return domain.Placement{}, fmt.Errorf("scheduler: 提交放置失败: %w", err)
	}
	return domain.Placement{
		TaskID: task.TaskID, Realm: task.Realm, NodeID: nodeID, Attempt: attempt,
		State: domain.StatePlaced, FencingToken: lease.FencingToken, AssignedClusterID: assignedCluster,
	}, nil
}

// QueueTask 无候选节点时把任务落 PENDING（drain loop 后续重试）。
// 幂等：活跃 attempt 与已取消身份保持不变；其他普通终态任务可重置回
// PENDING（保留 attempt 高水位，下次放置自然 +1）。
func (s *Store) QueueTask(ctx context.Context, lease *domain.Lease, task domain.Task) (domain.TaskState, error) {
	if !domain.ValidRequiredNodeID(task.RequiredNodeID) {
		return "", ErrTaskIdentityConflict
	}
	tx, err := s.beginWork(ctx)
	if err != nil {
		return "", fmt.Errorf("scheduler: 开启事务失败: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := checkFencing(ctx, tx, lease); err != nil {
		return "", err
	}
	if err := ensureQueueFairness(ctx, tx, task); err != nil {
		return "", err
	}
	requiresJSON, err := json.Marshal(task.Requires)
	if err != nil {
		return "", fmt.Errorf("scheduler: 序列化 requires 失败: %w", err)
	}
	avoidNodesJSON, err := json.Marshal(task.AvoidNodes)
	if err != nil {
		return "", fmt.Errorf("scheduler: 序列化反亲和节点失败: %w", err)
	}
	preferredJSON, err := json.Marshal(task.PreferredClusters)
	if err != nil {
		return "", fmt.Errorf("scheduler: 序列化集群偏好失败: %w", err)
	}
	queue, weight := normalizedQueue(task)

	var state string
	var existingRealm string
	var existingWorker string
	var existingProject, existingRequiredNode string
	err = tx.QueryRow(ctx, `SELECT state, realm, worker_id, project_id, required_node_id FROM scheduler_tasks WHERE task_id = $1 FOR UPDATE`, task.TaskID).Scan(&state, &existingRealm, &existingWorker, &existingProject, &existingRequiredNode)
	if err == nil && (existingRealm != task.Realm || existingWorker != task.WorkerID || existingProject != task.ProjectID || existingRequiredNode != task.RequiredNodeID) {
		return "", ErrTaskIdentityConflict
	}
	if err == nil {
		if domain.TaskState(state).Terminal() && domain.TaskState(state) != domain.StateAborted && task.WorkerID == "" {
			if _, err := tx.Exec(ctx, `
				UPDATE scheduler_tasks SET state = 'PENDING', requires = $2, priority = $3,
					residency = $4, deadline_ms = $5, queue = $6, weight = $7, avoid_nodes = $8,
					worker_id = $9, project_id = $10, cluster_id = $11, node_id = NULL,
					preferred_clusters = $12,
						assigned_cluster_id='',next_check_at=0,schedule_checks=0,pending_reason='awaiting-placement',
						updated_at = `+nowMS+`
				WHERE task_id = $1`, task.TaskID, string(requiresJSON), task.Priority,
				task.Residency, task.DeadlineMS, queue, weight, string(avoidNodesJSON), task.WorkerID, task.ProjectID, task.ClusterID, string(preferredJSON)); err != nil {
				return "", fmt.Errorf("scheduler: 重置排队失败: %w", err)
			}
			state = string(domain.StatePending)
		}
		if err := tx.Commit(ctx); err != nil {
			return "", fmt.Errorf("scheduler: 提交排队失败: %w", err)
		}
		return domain.TaskState(state), nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("scheduler: 查询任务失败: %w", err)
	}

	if _, err := tx.Exec(ctx, `
			INSERT INTO scheduler_tasks
			(task_id, realm, cluster_id, requires, priority, residency, deadline_ms, queue, weight, avoid_nodes, state, attempt, fencing_token, created_at, updated_at, worker_id, project_id, preferred_clusters, required_node_id)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING', 0, $11, `+nowMS+`, `+nowMS+`, $12, $13, $14, $15)`,
		task.TaskID, task.Realm, task.ClusterID, string(requiresJSON), task.Priority, task.Residency, task.DeadlineMS, queue, weight, string(avoidNodesJSON), lease.FencingToken, task.WorkerID, task.ProjectID, string(preferredJSON), task.RequiredNodeID); err != nil {
		return "", fmt.Errorf("scheduler: 写排队任务失败: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE scheduler_tasks SET requested_cluster_id=$2 WHERE task_id=$1`, task.TaskID, task.ClusterID); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", fmt.Errorf("scheduler: 提交排队失败: %w", err)
	}
	return domain.StatePending, nil
}
