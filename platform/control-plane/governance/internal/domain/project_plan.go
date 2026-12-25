package domain

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

// A revision contains only explicitly shared planning data. Run identities,
// delivery state and cost are never accepted from the plan author.
type PlanSpec struct {
	Title         string     `json:"title"`
	Cluster       string     `json:"cluster"`
	Reviewer      string     `json:"reviewer"`
	Parallel      int        `json:"parallel"`
	PersonLimit   int        `json:"person_limit,omitempty"`
	ReminderHours int        `json:"reminder_hours"`
	Nodes         []PlanNode `json:"nodes"`
}

type PlanNode struct {
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	Instruction string   `json:"instruction"`
	Criteria    []string `json:"criteria"`
	Skills      []string `json:"skills"`
	Depends     []string `json:"depends"`
	Policy      string   `json:"policy"`
	Worker      string   `json:"worker"`
	Priority    int      `json:"priority"`
	Milestone   string   `json:"milestone"`
	Due         string   `json:"due"`
	Days        int      `json:"days"`
}

type PlanChange struct {
	TaskID        string           `json:"task_id,omitempty"`
	RunID         string           `json:"run_id,omitempty"`
	Manager       *ManagerSettings `json:"manager,omitempty"`
	Defaults      *PlanDefaults    `json:"defaults,omitempty"`
	ExpectedRealm string           `json:"expected_realm"`
	ExpectedUser  string           `json:"expected_user"`
	Action        string           `json:"action"`
	Room          string           `json:"room"`
	Source        string           `json:"source"`
	ID            string           `json:"id"`
	Expected      int              `json:"expected"`
	Reason        string           `json:"reason"`
	Spec          PlanSpec         `json:"spec"`
}

// Worker and reviewer are project member IDs, not execution grants.
type PlanDefaults struct {
	Revision      int    `json:"revision"`
	Worker        string `json:"worker"`
	Reviewer      string `json:"reviewer"`
	ReminderHours int    `json:"reminder_hours"`
}

func (d PlanDefaults) Valid() bool {
	return d.Revision >= 0 && d.ReminderHours >= 1 && d.ReminderHours <= 720 &&
		(d.Worker == "" || validPlanKey("user:"+d.Worker) && d.Worker != d.Reviewer) &&
		(d.Reviewer == "" || validPlanKey(d.Reviewer))
}

type PlanRevision struct {
	Revision int       `json:"revision"`
	Spec     PlanSpec  `json:"spec"`
	Author   string    `json:"author"`
	Reason   string    `json:"reason"`
	At       time.Time `json:"at"`
}

type PlanProposal struct {
	Spec   PlanSpec `json:"spec"`
	Reason string   `json:"reason"`
	Author string   `json:"author"`
}

type PlanInput struct {
	Node   string `json:"node"`
	Run    string `json:"run"`
	Digest string `json:"digest"`
}

type PlanBinding struct {
	DeliveryAttempts int         `json:"delivery_attempts,omitempty"`
	QueuedSince      *time.Time  `json:"queued_since,omitempty"`
	RetryAt          *time.Time  `json:"retry_at,omitempty"`
	Delivering       bool        `json:"delivering,omitempty"`
	Scheduling       string      `json:"scheduling,omitempty"`
	AvoidNode        string      `json:"avoid_node,omitempty"`
	FailureKind      string      `json:"failure_kind,omitempty"`
	Run              string      `json:"run,omitempty"`
	Attempt          int         `json:"attempt,omitempty"`
	Inputs           []PlanInput `json:"inputs,omitempty"`
	Task             string      `json:"task,omitempty"`
	State            string      `json:"state,omitempty"`
	Business         string      `json:"business,omitempty"`
	Worker           string      `json:"worker,omitempty"`
	Node             string      `json:"node,omitempty"`
	Updated          *time.Time  `json:"updated,omitempty"`
	RunCost          *float64    `json:"run_cost,omitempty"`
	RetryCost        *float64    `json:"retry_cost,omitempty"`
	FailedCost       *float64    `json:"failed_cost,omitempty"`
	Cost             *float64    `json:"cost,omitempty"`
	Restricted       bool        `json:"restricted,omitempty"`
	Issue            string      `json:"issue,omitempty"`
}

type ProjectPlan struct {
	ID       string                 `json:"id"`
	Realm    string                 `json:"-"`
	Project  string                 `json:"project"`
	Owner    string                 `json:"owner"`
	Room     string                 `json:"room"`
	Source   string                 `json:"source"`
	Active   bool                   `json:"active"`
	Revision int                    `json:"revision"`
	Spec     PlanSpec               `json:"spec"`
	Pending  *PlanProposal          `json:"pending,omitempty"`
	Updated  time.Time              `json:"updated"`
	Bindings map[string]PlanBinding `json:"bindings"`
}

var planKey = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,160}$`)

func validPlanKey(s string) bool {
	return s != "." && s != ".." && planKey.MatchString(s)
}

func (p PlanChange) Validate() error {
	if p.Action == "create" {
		if !validPlanKey(p.Source) || (p.Room != "" && !validPlanKey(p.Room)) || p.Expected != 0 || p.ID != "" {
			return fmt.Errorf("计划来源无效")
		}
	} else if !validPlanKey(p.ID) || p.Expected < 1 {
		return fmt.Errorf("计划标识或版本无效")
	}
	switch p.Action {
	case "start", "pause", "approve", "withdraw":
		return nil
	case "reject":
		if strings.TrimSpace(p.Reason) == "" || len(p.Reason) > 2000 {
			return fmt.Errorf("请填写退回原因")
		}
		return nil
	case "revise":
		if strings.TrimSpace(p.Reason) == "" {
			return fmt.Errorf("请填写变更原因")
		}
	case "create":
	default:
		return fmt.Errorf("未知计划操作")
	}
	s := p.Spec
	if s.PersonLimit < 0 || s.PersonLimit > 100 {
		return fmt.Errorf("个人在办上限应为 0 至 100")
	}
	if len(p.Reason) > 2000 || strings.TrimSpace(s.Title) == "" || len([]rune(s.Title)) > 6000 || len(s.Nodes) < 1 || len(s.Nodes) > 64 || s.Parallel < 1 || s.Parallel > 16 || s.ReminderHours < 1 || s.ReminderHours > 720 || (s.Cluster != "" && !validPlanKey(s.Cluster)) || len(s.Reviewer) > 160 {
		return fmt.Errorf("计划名称、并发、提醒周期或节点数无效")
	}
	nodes := map[string]PlanNode{}
	for _, n := range s.Nodes {
		if _, exists := nodes[n.ID]; exists || !validPlanKey(n.ID) || strings.TrimSpace(n.Title) == "" || len([]rune(n.Title)) > 240 || len(n.Criteria) == 0 || len(n.Skills) > 32 || n.Days < 0 || n.Days > 3650 || n.Priority < 0 || n.Priority > 9 || len(n.Milestone) > 240 || (n.Worker != "" && !validPlanKey(n.Worker)) {
			return fmt.Errorf("任务标识、名称、工期或验收条款无效：%s", n.ID)
		}
		if _, err := NormalizeIntent(n.Instruction, &IntentContract{AcceptanceCriteria: n.Criteria}); err != nil {
			return err
		}
		for _, skill := range n.Skills {
			if strings.TrimSpace(skill) == "" || len(skill) > 160 {
				return fmt.Errorf("无效能力要求")
			}
		}
		if n.Due != "" {
			if _, err := time.Parse(time.DateOnly, n.Due); err != nil {
				return fmt.Errorf("无效承诺日期")
			}
		}
		if n.Policy != "accepted" && n.Policy != "completed" {
			return fmt.Errorf("必须指定依赖放行规则")
		}
		nodes[n.ID] = n
	}
	state := map[string]int{}
	var visit func(string) error
	visit = func(id string) error {
		n, ok := nodes[id]
		if !ok || state[id] == 1 {
			return fmt.Errorf("依赖不存在或形成环路：%s", id)
		}
		if state[id] == 2 {
			return nil
		}
		state[id] = 1
		seen := map[string]bool{}
		for _, dep := range n.Depends {
			if seen[dep] {
				return fmt.Errorf("重复依赖：%s", dep)
			}
			seen[dep] = true
			if err := visit(dep); err != nil {
				return err
			}
		}
		state[id] = 2
		return nil
	}
	for id := range nodes {
		if err := visit(id); err != nil {
			return err
		}
	}
	return nil
}

// Ready is only a prefilter. The write transaction rechecks the current run,
// permissions, evidence and concurrency after locking the plan row.
func (p ProjectPlan) Ready(n PlanNode) bool {
	if !p.Active || p.Pending != nil || p.Bindings[n.ID].Task != "" {
		return false
	}
	running := 0
	for _, b := range p.Bindings {
		if DelegationStateActive(b.State) {
			running++
		}
	}
	if running >= p.Spec.Parallel {
		return false
	}
	for _, id := range n.Depends {
		b := p.Bindings[id]
		if b.Task == "" || b.State != DelegationCompleted || b.Business == BusinessRejected || b.Business == BusinessArchived || (n.Policy != "completed" && b.Business != BusinessDone) {
			return false
		}
	}
	return true
}

type planScope struct{ realm, project string }

type QueuedPlanNode struct {
	Plan  *ProjectPlan
	Node  PlanNode
	round int
}

// Equal-priority, equal-deadline work gets one turn per project, not per
// plan. Prefer the least recently changed plan as the first turn. Never
// reorder the authored DAG, even when two plans have equal priority.
func ReadyPlanQueue(plans []*ProjectPlan) []QueuedPlanNode {
	var queue []QueuedPlanNode
	for _, p := range plans {
		for _, n := range p.Spec.Nodes {
			if p.Ready(n) {
				queue = append(queue, QueuedPlanNode{Plan: p, Node: n})
			}
		}
	}
	sort.SliceStable(queue, func(i, j int) bool {
		a, b := queue[i], queue[j]
		if a.Node.Priority != b.Node.Priority {
			return a.Node.Priority > b.Node.Priority
		}
		if a.Node.Due != b.Node.Due {
			return b.Node.Due == "" || a.Node.Due != "" && a.Node.Due < b.Node.Due
		}
		if !a.Plan.Updated.Equal(b.Plan.Updated) {
			return a.Plan.Updated.Before(b.Plan.Updated)
		}
		return a.Plan.ID < b.Plan.ID
	})
	for start := 0; start < len(queue); {
		turns := map[planScope]int{}
		end := start
		for end < len(queue) && queue[end].Node.Priority == queue[start].Node.Priority && queue[end].Node.Due == queue[start].Node.Due {
			p := queue[end].Plan
			key := planScope{p.Realm, p.Project}
			queue[end].round = turns[key]
			turns[key]++
			end++
		}
		group := queue[start:end]
		sort.SliceStable(group, func(i, j int) bool { return group[i].round < group[j].round })
		start = end
	}
	return queue
}
