package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func (s *Server) projectPlans(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) || !s.requireCollaborationPrincipal(w, r, c) {
		return
	}
	project := r.PathValue("projectID")
	ctx := r.Context()
	if !s.requirePermission(ctx, w, c, actionDelegate, domain.PermissionResource{Kind: "delegation", ProjectID: project}) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	q := r.URL.Query()
	inventory := q.Get("delivery") == "page"
	if q.Has("delivery") {
		single := q.Get("delivery") == "1" && len(q["id"]) == 1 && q.Get("id") != ""
		paged := inventory && len(q["offset"]) == 1 && q.Get("offset") != ""
		if r.Method != http.MethodGet || len(q) != 2 || len(q["delivery"]) != 1 || !(single || paged) {
			writeError(w, http.StatusBadRequest, "invalid_delivery", "请选择单份计划或一页项目成果")
			return
		}
	}
	if r.Method == http.MethodGet && r.URL.Query().Has("manager") {
		if len(r.URL.Query()) != 1 || len(r.URL.Query()["manager"]) != 1 {
			writeError(w, 400, "invalid_report", "巡检与计划查询不能混用")
			return
		}
		s.projectManager(w, r, c, project, r.URL.Query().Get("manager"), nil)
		return
	}
	defaults := func(update *domain.PlanDefaults) {
		d, err := s.store.PlanDefaults(ctx, c.realm, project, c.userID, update)
		if errors.Is(err, store.ErrConflict) {
			writeError(w, 409, "defaults_changed", "项目默认值已变化，请重新读取")
			return
		}
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"project": project, "user": c.userID, "realm": c.realm, "defaults": d})
	}
	if r.Method == http.MethodGet && r.URL.Query().Get("defaults") == "1" {
		defaults(nil)
		return
	}
	if r.Method == http.MethodPost {
		var change domain.PlanChange
		if !decodeJSON(w, r, &change) {
			return
		}
		if change.ExpectedRealm != c.realm || change.ExpectedUser != c.userID {
			writeError(w, 409, "account_changed", "账号已变化，请重新打开项目")
			return
		}
		if change.Action == "recovery_preview" {
			s.previewReassignment(w, r, c, project, change)
			return
		}
		if change.Action == "manager" || change.Action == "inspect" || change.Action == "approve_recovery" || change.Action == "revoke_recovery" {
			s.projectManager(w, r, c, project, "", &change)
			return
		}
		if change.Action == "defaults" {
			if change.Defaults == nil {
				writeError(w, 400, "invalid_defaults", "缺少项目默认值")
				return
			}
			defaults(change.Defaults)
			return
		}
		for i := range change.Spec.Nodes {
			n := &change.Spec.Nodes[i]
			if n.Skills == nil {
				n.Skills = []string{}
			}
			if n.Depends == nil {
				n.Depends = []string{}
			}
		}
		if change.Action == "preflight" || change.Action == "preview" {
			s.previewPlan(w, r, c, project, change)
			return
		}
		if change.Action == "start" && s.cfg.SchedulerURL == "" {
			writeError(w, 503, "scheduler_unavailable", "调度服务尚未连接")
			return
		}
		id, err := s.store.ChangePlan(ctx, c.realm, project, c.userID, newID("plan"), change)
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, 200, map[string]string{"id": id, "project": project})
		return
	}
	withEvents := q.Get("events") == "1"
	if withEvents && (q.Get("id") == "" || q.Has("offset") || q.Has("before") && q.Has("after")) || !withEvents && (q.Has("before") || q.Has("after")) {
		writeError(w, 400, "invalid_activity", "请选择单份计划和一个轨迹方向")
		return
	}
	offset := 0
	if raw := q.Get("offset"); raw != "" {
		var err error
		offset, err = strconv.Atoi(raw)
		if err != nil || offset < 0 || offset > 1000000 {
			writeError(w, 400, "invalid_offset", "分页无效")
			return
		}
	}
	read, limit := s.store.ProjectPlans, 20
	if q.Has("delivery") {
		read, limit = s.store.ProjectDeliveryPlans, store.DeliveryPageSize
	}
	plans, history, role, err := read(ctx, c.realm, project, c.userID, q.Get("id"), q.Get("room"), offset, isRealmAdmin(c))
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	more := len(plans) > limit
	if more {
		plans = plans[:limit]
	}
	allowed, err := s.taskPageAccess(ctx, c)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	for _, p := range plans {
		for key, b := range p.Bindings {
			if b.Task == "" {
				continue
			}
			ok, err := allowed(project, b.Task)
			if err != nil {
				s.respondStoreError(w, err)
				return
			}
			if !ok {
				p.Bindings[key] = domain.PlanBinding{Restricted: true}
			}
		}
		filterPlanInputs(p)
	}
	result := map[string]any{"role": role, "user": c.userID, "realm": c.realm, "project": project, "more": more}
	if inventory {
		groups := make([]map[string]any, 0, len(plans))
		for _, plan := range plans {
			items, err := s.store.ReadPlanDelivery(ctx, plan, c.userID, isRealmAdmin(c))
			if err != nil {
				s.respondStoreError(w, err)
				return
			}
			titles := map[string]string{}
			limited := false
			for _, node := range plan.Spec.Nodes {
				b := plan.Bindings[node.ID]
				if b.Restricted {
					limited = true
				} else if b.Task != "" && b.Run != "" {
					titles[node.ID] = node.Title
				}
			}
			groups = append(groups, map[string]any{"id": plan.ID, "title": plan.Spec.Title, "revision": plan.Revision, "titles": titles, "limited": limited, "items": items})
		}
		result["plans"], result["offset"], result["limit"] = groups, offset, limit
		writeJSON(w, http.StatusOK, result)
		return
	}
	if q.Has("delivery") {
		if len(plans) != 1 {
			s.respondStoreError(w, store.ErrNotFound)
			return
		}
		// Re-apply visibility and policy even if a caller already has a plan
		// snapshot. A review or a withdrawal can change independently of it.
		items, err := s.store.ReadPlanDelivery(ctx, plans[0], c.userID, isRealmAdmin(c))
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		result["id"], result["revision"], result["items"] = plans[0].ID, plans[0].Revision, items
		writeJSON(w, http.StatusOK, result)
		return
	}
	if q.Get("id") != "" && len(plans) == 1 {
		// Fingerprint the authorized projection, not just its revision: a
		// revoked grant, a new attempt or a metering change must invalidate it.
		stamp, err := planSnapshot(plans[0], c.userID, role, q.Get("room"))
		if err != nil {
			s.respondStoreError(w, err)
			return
		}
		result["snapshot"] = stamp
		if withEvents {
			activity, err := s.store.ReadPlanActivity(ctx, plans[0], c.userID, q.Get("room"), q.Get("after"), q.Get("before"), q.Get("known") != "")
			if err != nil {
				s.respondStoreError(w, err)
				return
			}
			result["activity"] = activity
		}
		if q.Get("known") == stamp {
			result["unchanged"] = true
			writeJSON(w, 200, result)
			return
		}
	}
	result["plans"], result["history"] = plans, history
	writeJSON(w, 200, result)
}

func planSnapshot(p *domain.ProjectPlan, user, role, room string) (string, error) {
	h := sha256.New()
	err := json.NewEncoder(h).Encode([]any{"plan-v1", p.Realm, user, role, room, p})
	return hex.EncodeToString(h.Sum(nil)), err
}

func (s *Server) previewPlan(w http.ResponseWriter, r *http.Request, c caller, project string, change domain.PlanChange) {
	ctx := r.Context()
	result := map[string]any{"realm": c.realm, "user": c.userID, "project": project}
	var draft *domain.PlanChange
	if change.Action == "preflight" {
		change.Action = "create"
		if err := change.Validate(); err != nil {
			writeError(w, 400, "invalid_plan", err.Error())
			return
		}
		draft = &change
	}
	if err := s.store.CheckPlanEditor(ctx, c.realm, project, c.userID, draft); err != nil {
		s.respondStoreError(w, err)
		return
	}
	if draft != nil {
		result["valid"] = true
		writeJSON(w, 200, result)
		return
	}
	if len(change.Spec.Nodes) != 1 || len(change.Spec.Nodes[0].Skills) > 32 || change.Spec.PersonLimit < 0 || change.Spec.PersonLimit > 100 {
		writeError(w, 400, "invalid_preview", "请核对任务与在办上限")
		return
	}
	if !s.requirePermission(ctx, w, c, actionDelegate, domain.PermissionResource{Kind: "delegation-preview", ProjectID: project}) {
		return
	}
	n := change.Spec.Nodes[0]
	req := domain.DelegationSpec{ProjectID: project, Intent: n.Instruction, RequiredSkills: n.Skills}
	if err := s.prepareDelegationIntent(ctx, c, &req, nil); err != nil {
		s.respondStoreError(w, err)
		return
	}
	profiles, err := s.store.PlanWorkerProfiles(ctx, c.realm, project)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	preview, err := rankDelegation(req, profiles)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	candidates := make([]map[string]any, 0, len(preview.Candidates))
	for _, worker := range preview.Candidates {
		reason := planWorkerIssue(worker, change.Spec.PersonLimit)
		candidates = append(candidates, map[string]any{"worker_id": worker.WorkerID, "display_name": worker.DisplayName,
			"eligible": reason == "", "active_tasks": worker.ActiveTasks, "reason": reason})
	}
	result["candidates"] = candidates
	writeJSON(w, 200, result)
}

func (s *Server) previewReassignment(w http.ResponseWriter, r *http.Request, c caller, project string, change domain.PlanChange) {
	if change.ID == "" || change.Expected < 1 || change.TaskID == "" || change.RunID == "" {
		writeError(w, 400, "invalid_preview", "缺少计划版本或运行标识")
		return
	}
	if err := s.store.CheckPlanEditor(r.Context(), c.realm, project, c.userID, nil); err != nil {
		s.respondStoreError(w, err)
		return
	}
	if !s.requirePermission(r.Context(), w, c, actionDelegate, domain.PermissionResource{Kind: "delegation-preview", ProjectID: project}) {
		return
	}
	r.SetPathValue("taskID", change.TaskID)
	task, ok := s.taskParticipant(w, r, c)
	if !ok {
		return
	}
	if task.ProjectID != project || task.SchedulerTaskID != change.RunID || !task.Recoverable() {
		writeError(w, 409, "recovery_conflict", "执行状态已变化，请重新核对")
		return
	}
	schedule, err := scheduleFromTask(task)
	if err != nil {
		writeError(w, 409, "invalid_schedule_snapshot", "调度约束无效")
		return
	}
	workers, err := s.reassignmentCandidates(r.Context(), task, schedule, &change)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	candidates := make([]map[string]any, 0, len(workers))
	for _, worker := range workers {
		if worker.Eligible && worker.WorkerID != task.AssigneeWorkerID {
			candidates = append(candidates, map[string]any{"worker_id": worker.WorkerID, "display_name": worker.DisplayName, "active_tasks": worker.ActiveTasks})
		}
	}
	writeJSON(w, 200, map[string]any{"realm": c.realm, "user": c.userID, "project": project, "id": change.ID, "revision": change.Expected,
		"task_id": task.ID, "run_id": change.RunID, "candidates": candidates})
}

func (s *Server) reassignmentCandidates(ctx context.Context, task domain.DelegatedTask, schedule *delegationSchedule, previewOf *domain.PlanChange) ([]domain.DelegationCandidate, error) {
	spec := domain.DelegationSpec{IntentContract: task.IntentContract, Title: task.Title, Intent: task.Intent, ProjectID: task.ProjectID,
		RequiredTags: task.RequiredTags, RequiredSkills: task.RequiredSkills}
	if schedule != nil {
		spec.Residency, spec.RequiredTrustLevel = schedule.Residency, schedule.TrustLevel
	}
	limit, managed, err := s.store.PlanReassignmentLimit(ctx, task, previewOf)
	if err != nil {
		return nil, err
	}
	if !managed {
		preview, err := s.matchDelegation(ctx, task.Realm, spec)
		return preview.Candidates, err
	}
	profiles, err := s.store.PlanWorkerProfiles(ctx, task.Realm, task.ProjectID)
	if err != nil {
		return nil, err
	}
	preview, err := rankDelegation(spec, profiles)
	if err != nil {
		return nil, err
	}
	scoped := preview.Candidates[:0]
	for _, worker := range preview.Candidates {
		// A replacement must remain independent of the delivery reviewer.
		if worker.UserID != task.RequesterUserID && planWorkerIssue(worker, limit) == "" {
			scoped = append(scoped, worker)
		}
	}
	return scoped, nil
}

// Do not publish a candidate's individual score or private load in plan issues.
func planWorkerIssue(worker domain.DelegationCandidate, limit int) string {
	if worker.WorkerKind == domain.WorkerHuman && limit > 0 && worker.ActiveTasks >= limit {
		return store.ErrPlanCapacity.Error()
	}
	if worker.Eligible {
		return ""
	}
	if len(worker.Rationale) > 0 {
		switch reason := worker.Rationale[0]; {
		case strings.HasPrefix(reason, "负载"):
			return "执行资源负载过高，等待容量释放"
		case strings.HasPrefix(reason, "Agent 执行态"):
			return "Agent 暂无可用节点"
		case strings.Contains(reason, "技能"):
			return "暂无匹配技能，请检查任务与能力要求"
		}
	}
	return "执行者当前不满足派单约束"
}

func filterPlanInputs(p *domain.ProjectPlan) {
	for key, b := range p.Bindings {
		visible := b.Inputs[:0]
		for _, input := range b.Inputs {
			if p.Bindings[input.Node].Task != "" {
				visible = append(visible, input)
			}
		}
		b.Inputs = visible
		p.Bindings[key] = b
	}
}

func (s *Server) runPlans(ctx context.Context) {
	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for {
		// Project already committed decisions even while the scheduler RPC
		// is unavailable or the delivery loop is waiting on a slow request.
		if _, err := s.store.ReconcilePlanRuns(ctx); err != nil && ctx.Err() == nil {
			s.log.Warn("reconcile project run placements", "err", err)
		}
		if s.gate().Ready {
			plans, err := s.store.PendingPlans(ctx)
			if err == nil {
				s.advancePlans(ctx, plans)
			} else if ctx.Err() == nil {
				s.log.Warn("read project plans", "err", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Server) dispatchNode(ctx context.Context, c caller, p *domain.ProjectPlan, n domain.PlanNode, profiles []domain.UserProfile) string {
	d, err := s.permissionDecision(ctx, c, actionDelegate, domain.PermissionResource{Kind: "delegation", ProjectID: p.Project})
	if err != nil || !d.Allowed {
		return "负责人派单权限待核对"
	}
	for _, key := range n.Depends {
		if ok, err := s.collaborationTaskVisible(ctx, c, p.Bindings[key].Task, p.Project); err != nil || !ok {
			return "前置任务访问权限待核对"
		}
	}
	req := delegationRequest{DelegationSpec: domain.DelegationSpec{Title: n.Title, Intent: n.Instruction, ProjectID: p.Project, RequiredSkills: n.Skills, IntentContract: &domain.IntentContract{AcceptanceCriteria: n.Criteria}}, AssigneeWorkerID: n.Worker, Schedule: &delegationSchedule{ClusterID: p.Spec.Cluster, Queue: "delegated", Priority: n.Priority, Weight: 1}}
	if err := s.prepareDelegationIntent(ctx, c, &req.DelegationSpec, &req.Schedule); err != nil {
		return "任务约束无效"
	}
	preview, err := rankDelegation(req.DelegationSpec, profiles)
	if err != nil {
		return "无法读取执行资源"
	}
	var blocker string
	limits := map[string]int{}
	for _, profile := range profiles {
		limit := p.Spec.PersonLimit
		if profile.WorkerKind == domain.WorkerAgent {
			limit = profile.MaxConcurrency
		}
		limits[profile.WorkerID] = limit
	}
	var candidates []domain.DelegationCandidate
	for _, worker := range preview.Candidates {
		if n.Worker != "" && n.Worker != worker.WorkerID {
			continue
		}
		if reason := planWorkerIssue(worker, p.Spec.PersonLimit); reason != "" {
			if blocker == "" {
				blocker = reason
			}
			continue
		}
		candidates = append(candidates, worker)
	}
	for len(candidates) > 0 {
		token := newID("hold")
		idx, err := s.store.ReservePlanWorker(ctx, p, n.ID, token, candidates, limits)
		if errors.Is(err, store.ErrPlanCapacity) {
			return store.ErrPlanCapacity.Error()
		}
		if errors.Is(err, store.ErrConflict) {
			return ""
		}
		if err != nil {
			s.log.Warn("reserve project worker", "plan", p.ID, "err", err)
			return "执行资源预留失败，等待重试"
		}
		worker := candidates[idx]
		candidates = append(candidates[:idx], candidates[idx+1:]...)
		task, run, err := s.delegationRecords(c, req, preview, &worker)
		if err != nil {
			_ = s.store.ReleasePlanWorker(ctx, p.Realm, token)
			return "无法准备调度参数"
		}
		if err = s.store.BindPlanTask(ctx, p, n.ID, token, task, run); err != nil {
			_ = s.store.ReleasePlanWorker(ctx, p.Realm, token)
			if errors.Is(err, store.ErrPlanBudget) {
				return store.ErrPlanBudget.Error()
			}
			if errors.Is(err, store.ErrPlanMember) || errors.Is(err, store.ErrPlanCapacity) {
				blocker = err.Error()
				continue
			}
			s.log.Warn("plan dispatch deferred", "plan", p.ID, "node", n.ID, "err", err)
			return "派单等待复核：权限、版本或前置证据已变化"
		}
		p.Bindings[n.ID] = domain.PlanBinding{Task: task.ID, State: task.State, Worker: worker.WorkerID}
		return ""
	}
	if blocker != "" {
		return blocker
	}
	if n.Worker != "" {
		return "指定执行者不可用，请检查技能与在办上限"
	}
	if len(preview.Candidates) == 0 {
		return "暂无项目执行者，请核对项目成员与执行资源"
	}
	return "暂无符合要求的执行者，请核对技能与在办上限"
}
