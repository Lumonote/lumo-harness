package server

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

type reportRisk struct {
	Recovery  *store.RecoveryReview `json:"recovery,omitempty"`
	Task      string                `json:"task"`
	Title     string                `json:"title"`
	Reason    string                `json:"reason"`
	Since     time.Time             `json:"since"`
	Escalated bool                  `json:"escalated"`
}

type reportSummary struct {
	Total     int          `json:"total"`
	Active    int          `json:"active"`
	Accepted  int          `json:"accepted"`
	Review    int          `json:"review"`
	Changed   int          `json:"changed"`
	Escalated int          `json:"escalated"`
	Risks     []reportRisk `json:"risks"`
}

func summarizeReport(r store.ManagerReport, allowed func(string, string) (bool, error), project string) (reportSummary, error) {
	out := reportSummary{Risks: []reportRisk{}}
	if r.Generated == nil {
		return out, nil
	}
	window := 24 * time.Hour
	if strings.HasPrefix(r.Selected, "weekly:") {
		window *= 7
	}
	start := r.Generated.Add(-window)
	for _, f := range r.Facts {
		title, visible := r.Titles[f.Task]
		if !visible {
			continue
		}
		ok, err := allowed(project, f.Task)
		if err != nil {
			return reportSummary{}, err
		}
		if !ok {
			continue
		}
		out.Total++
		if f.Accepted {
			out.Accepted++
		}
		if f.Active {
			out.Active++
		}
		if f.Review {
			out.Review++
		}
		if f.Updated.After(start) && !f.Updated.After(*r.Generated) {
			out.Changed++
		}
		if f.Risk != "" && f.Since != nil {
			risk := reportRisk{Task: f.Task, Title: title, Reason: f.Risk, Since: *f.Since, Escalated: f.Escalated}
			if rev, ok := r.Reviews[f.Task]; ok && rev.Run == f.Run && f.Risk == "failed" {
				risk.Recovery = &rev
			}
			out.Risks = append(out.Risks, risk)
			if f.Escalated {
				out.Escalated++
			}
		}
	}
	sort.Slice(out.Risks, func(i, j int) bool {
		a, b := out.Risks[i], out.Risks[j]
		if a.Escalated != b.Escalated {
			return a.Escalated
		}
		if !a.Since.Equal(b.Since) {
			return a.Since.Before(b.Since)
		}
		return a.Task < b.Task
	})
	return out, nil
}

func (s *Server) projectManager(w http.ResponseWriter, r *http.Request, c caller, project, selected string, change *domain.PlanChange) {
	ctx := r.Context()
	result := map[string]any{"user": c.userID, "realm": c.realm, "project": project}
	fail := func(err error) {
		if errors.Is(err, store.ErrConflict) {
			writeError(w, 409, "manager_changed", "巡检设置已变化，请重新读取")
			return
		}
		s.respondStoreError(w, err)
	}
	if change != nil {
		if change.Action == "manager" {
			if change.Manager == nil {
				writeError(w, 400, "invalid_manager", "缺少巡检设置")
				return
			}
			if change.Manager.Enabled && strings.TrimSpace(s.cfg.SchedulerURL) == "" {
				writeError(w, 503, "scheduler_unavailable", "调度服务尚未连接")
				return
			}
			watch, err := s.store.ConfigureManager(ctx, c.realm, project, c.userID, *change.Manager)
			if err != nil {
				fail(err)
				return
			}
			result["watch"], result["role"] = watch, "owner"
			writeJSON(w, 200, result)
			return
		}
		if change.Action == "approve_recovery" || change.Action == "revoke_recovery" {
			if !s.requirePermission(ctx, w, c, actionDelegate, domain.PermissionResource{Kind: "task", ID: change.TaskID, ProjectID: project}) {
				return
			}
			if err := s.store.ReviewRecovery(ctx, c.realm, project, c.userID, *change, isRealmAdmin(c)); err != nil {
				fail(err)
				return
			}
		} else if err := s.store.InspectProject(ctx, c.realm, project, c.userID, change.Expected); err != nil {
			fail(err)
			return
		}
		selected = "latest"
	}
	if selected == "" || len(selected) > 18 {
		writeError(w, 400, "invalid_report", "请选择巡检或报告")
		return
	}
	page, err := s.store.ManagerReport(ctx, c.realm, project, c.userID, selected, isRealmAdmin(c))
	if err != nil {
		fail(err)
		return
	}
	result["watch"], result["role"] = page.Watch, page.Role
	if selected != "config" {
		allowed, err := s.taskPageAccess(ctx, c)
		if err != nil {
			fail(err)
			return
		}
		summary, err := summarizeReport(page, allowed, project)
		if err != nil {
			fail(err)
			return
		}
		result["selected"], result["reports"], result["generated"], result["summary"] = selected, page.Reports, page.Generated, summary
	}
	writeJSON(w, 200, result)
}

func (s *Server) runProjectManager(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		for n := 0; n < 16 && s.gate().Ready && ctx.Err() == nil; n++ {
			worked, err := s.store.InspectDueProject(ctx)
			if err != nil && ctx.Err() == nil {
				s.log.Warn("project inspection failed", "err", err)
			}
			if !worked {
				break
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
