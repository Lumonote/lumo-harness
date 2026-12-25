package server

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

type portfolioAssignment struct {
	Plan       string `json:"plan"`
	Node       string `json:"node"`
	Title      string `json:"title"`
	Priority   int    `json:"priority"`
	Due        string `json:"due"`
	Worker     string `json:"worker"`
	State      string `json:"state"`
	Machine    string `json:"machine,omitempty"`
	Days       int    `json:"days"`
	Downstream int    `json:"downstream"`
}
type portfolioSummary struct {
	ID          string                `json:"id"`
	Count       int                   `json:"count"`
	Done        int                   `json:"done"`
	Risks       int                   `json:"risks"`
	Limited     bool                  `json:"limited"`
	Cost        *float64              `json:"cost,omitempty"`
	Assignments []portfolioAssignment `json:"assignments"`
}

func (s *portfolioSummary) add(p *domain.ProjectPlan, now time.Time) {
	now = now.UTC()
	known := true
	accepted := func(b domain.PlanBinding) bool {
		return b.State == "COMPLETED" && b.Business == "DONE" && !b.Restricted
	}
	durations := map[string]int{}
	children := map[string][]string{}
	for _, n := range p.Spec.Nodes {
		b := p.Bindings[n.ID]
		if b.Restricted || (!accepted(b) && n.Days < 1) {
			known = false
		}
		if b.Restricted || b.Task != "" {
			continue
		}
		for _, parent := range n.Depends {
			if !p.Bindings[parent].Restricted {
				children[parent] = append(children[parent], n.ID)
			}
		}
	}
	if known {
		// A valid DAG has at most 64 nodes. Resolve each duration once.
		nodes := map[string]domain.PlanNode{}
		for _, n := range p.Spec.Nodes {
			nodes[n.ID] = n
		}
		var finish func(string) int
		finish = func(id string) int {
			if v, ok := durations[id]; ok {
				return v
			}
			durations[id] = 0
			n := nodes[id]
			days := 0
			for _, parent := range n.Depends {
				days = max(days, finish(parent))
			}
			if !accepted(p.Bindings[id]) {
				days += n.Days
			}
			durations[id] = days
			return days
		}
		for _, n := range p.Spec.Nodes {
			finish(n.ID)
		}
	}
	for _, n := range p.Spec.Nodes {
		b := p.Bindings[n.ID]
		if b.Restricted {
			s.Limited = true
			continue
		}
		s.Count++
		if b.Cost != nil {
			if s.Cost == nil {
				s.Cost = new(float64)
			}
			*s.Cost += *b.Cost
		}
		if accepted(b) {
			s.Done++
			continue
		}
		risk := b.Issue != "" || b.State == "BLOCKED" || b.State == "FAILED" || b.State == "CANCELLED" || b.Business == "REJECTED" || b.Business == "IN_REVIEW" || b.Business == "VERIFYING" || b.Business == "AWAITING_REVIEW"
		if b.Task == "" {
			for _, dep := range n.Depends {
				d := p.Bindings[dep]
				if n.Policy == "completed" {
					risk = risk || d.State != "COMPLETED" || d.Business == "REJECTED" || d.Business == "ARCHIVED"
				} else {
					risk = risk || !accepted(d)
				}
			}
		}
		if n.Due != "" && n.Due < now.AddDate(0, 0, max(0, durations[n.ID]-1)).Format(time.DateOnly) {
			risk = true
		}
		if b.Updated != nil && now.Sub(*b.Updated) >= time.Duration(p.Spec.ReminderHours)*time.Hour {
			risk = true
		}
		if risk {
			s.Risks++
		}
		if b.Worker == "" || !domain.DelegationStateActive(b.State) {
			continue
		}
		seen := map[string]bool{n.ID: true}
		queue := []string{n.ID}
		for len(queue) > 0 {
			head := queue[0]
			queue = queue[1:]
			for _, child := range children[head] {
				if !seen[child] {
					seen[child] = true
					queue = append(queue, child)
				}
			}
		}
		s.Assignments = append(s.Assignments, portfolioAssignment{p.ID, n.ID, n.Title, n.Priority, n.Due, b.Worker, b.State, b.Node, n.Days, len(seen) - 1})
	}
}

var portfolioKey = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,160}$`)

type portfolioCursor struct {
	Scope string `json:"scope"`
	store.PortfolioBoundary
}

func portfolioStamp(value any) (string, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

func portfolioAfter(cursor, scope string, rows map[string]*portfolioSummary) (store.PortfolioBoundary, error) {
	var token portfolioCursor
	if cursor == "" {
		return token.PortfolioBoundary, nil
	}
	if len(cursor) <= 1024 {
		data, err := base64.RawURLEncoding.DecodeString(cursor)
		if err == nil && json.Unmarshal(data, &token) == nil && token.Scope == scope && rows[token.Project] != nil && portfolioKey.MatchString(token.Plan) {
			return token.PortfolioBoundary, nil
		}
	}
	return store.PortfolioBoundary{}, errors.New("invalid portfolio cursor")
}

func (s *Server) portfolio(w http.ResponseWriter, r *http.Request) {
	if !s.requireCluster(w) {
		return
	}
	c, ok := s.caller(w, r)
	if !ok || !s.requireDelegationAuthority(w, r, c) || !s.requireCollaborationPrincipal(w, r, c) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	params := r.URL.Query()
	ids := params["project"]
	for key, values := range params {
		if key != "project" && ((key != "cursor" && key != "known") || len(values) != 1 || values[0] == "") {
			writeError(w, 400, "invalid_filter", "项目组合参数无效")
			return
		}
	}
	known := params.Get("known")
	if _, err := hex.DecodeString(known); err != nil || (known != "" && len(known) != 64) {
		writeError(w, 400, "invalid_snapshot", "项目组合版本无效")
		return
	}
	if len(ids) < 1 || len(ids) > 12 {
		writeError(w, 400, "invalid_projects", "每批请选择 1 至 12 个项目")
		return
	}
	ctx := r.Context()
	rows := map[string]*portfolioSummary{}
	for _, id := range ids {
		if !portfolioKey.MatchString(id) || id == "." || id == ".." || rows[id] != nil {
			writeError(w, 400, "invalid_projects", "项目标识无效或重复")
			return
		}
		if !s.requirePermission(ctx, w, c, actionDelegate, domain.PermissionResource{Kind: "delegation", ProjectID: id}) {
			return
		}
		rows[id] = &portfolioSummary{ID: id, Assignments: []portfolioAssignment{}}
	}
	scope, _ := portfolioStamp([]any{c.realm, c.userID, ids})
	after, err := portfolioAfter(params.Get("cursor"), scope, rows)
	if err != nil {
		writeError(w, 400, "invalid_cursor", "请重新读取当前账号下的项目组合")
		return
	}
	plans, paginate, err := s.store.PortfolioSnapshot(ctx, c.realm, c.userID, ids, isRealmAdmin(c), after)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	result := map[string]any{"user": c.userID, "realm": c.realm, "paginate": paginate}
	// Older clients see paginate=true and use the original plans route.
	// New clients consume the compact partial summaries and continue by key.
	if paginate {
		last := plans[len(plans)-1]
		cursor, _ := json.Marshal(portfolioCursor{scope, store.PortfolioBoundary{Project: last.Project, Plan: last.ID}})
		result["next_cursor"] = base64.RawURLEncoding.EncodeToString(cursor)
	}

	allowed, err := s.taskPageAccess(ctx, c)
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	now := time.Now()
	for _, p := range plans {
		for key, b := range p.Bindings {
			if b.Task == "" {
				continue
			}
			ok, err := allowed(p.Project, b.Task)
			if err != nil {
				s.respondStoreError(w, err)
				return
			}
			if !ok {
				p.Bindings[key] = domain.PlanBinding{Restricted: true}
			}
		}
		rows[p.Project].add(p, now)
	}
	ordered := make([]*portfolioSummary, 0, len(ids))
	for _, id := range ids {
		ordered = append(ordered, rows[id])
	}
	// A matching revision alone is insufficient. Task visibility, metering
	// and date-based risk may change independently of a plan edit.
	stamp, err := portfolioStamp([]any{scope, after, result["next_cursor"], ordered})
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	result["snapshot"] = stamp
	if known == stamp {
		result["unchanged"] = true
	} else {
		result["projects"] = ordered
	}
	writeJSON(w, 200, result)
}
