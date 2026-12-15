package server

import (
	"context"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

type planScope struct{ realm, project string }

type scanProfiles map[planScope][]domain.UserProfile

// Project-specific grants never cross scopes. A later cache miss reads the
// committed assignment from the DB, so increment only already loaded copies.
func (cache scanProfiles) assigned(realm, worker string) {
	for key, profiles := range cache {
		if key.realm != realm {
			continue
		}
		for i := range profiles {
			p := &profiles[i]
			if p.WorkerID != worker {
				continue
			}
			p.ActiveTasks++
			if p.WorkerKind == domain.WorkerAgent && p.MaxConcurrency > 0 {
				p.Load = float64(p.ActiveTasks) / float64(p.MaxConcurrency)
			}
			break
		}
	}
}

func (s *Server) advancePlans(ctx context.Context, plans []*domain.ProjectPlan) {
	cache := scanProfiles{}
	owners := map[*domain.ProjectPlan]*caller{}
	for _, item := range domain.ReadyPlanQueue(plans) {
		if ctx.Err() != nil {
			return
		}
		p, n := item.Plan, item.Node
		// Earlier turns may have filled the plan's last parallel slot.
		if !p.Ready(n) {
			continue
		}
		c, loaded := owners[p]
		if !loaded {
			access, err := s.store.GetUserAccess(ctx, p.Realm, p.Owner)
			if err != nil {
				s.log.Warn("project planner unavailable", "plan", p.ID, "err", err)
				owners[p] = nil
				continue
			}
			c = &caller{userID: p.Owner, realm: p.Realm, roles: map[string]bool{}}
			for _, r := range access.Roles {
				if r.Status == "active" && (r.ExpiresAt == nil || r.ExpiresAt.After(time.Now())) {
					c.roles[r.RoleID] = true
				}
			}
			owners[p] = c
		}
		if c == nil {
			continue
		}
		key := planScope{p.Realm, p.Project}
		profiles, loaded := cache[key]
		if !loaded {
			var err error
			profiles, err = s.store.PlanWorkerProfiles(ctx, p.Realm, p.Project)
			if err != nil {
				s.log.Warn("read project members", "plan", p.ID, "err", err)
				cache[key] = nil
				continue
			}
			cache[key] = profiles
		}
		if profiles == nil {
			continue
		}
		issue := s.dispatchNode(ctx, *c, p, n, profiles)
		if issue == "" {
			if worker := p.Bindings[n.ID].Worker; worker != "" {
				cache.assigned(p.Realm, worker)
			}
		} else if p.Bindings[n.ID].Issue != issue {
			if err := s.store.PlanIssue(ctx, p, n.ID, issue); err != nil {
				s.log.Warn("save dispatch blocker", "err", err)
			}
		}
	}
}
