package engine

import (
	"encoding/json"
	"fmt"

	"github.com/lumo-harness/platform/connector-gateway/contract"
	"github.com/lumo-harness/platform/flows/internal/domain"
)

type PreviewNode struct {
	NodeID           string   `json:"nodeId"`
	Operator         string   `json:"operator"`
	Available        bool     `json:"available"`
	Reason           string   `json:"reason,omitempty"`
	Effect           string   `json:"effect"`
	RetrySafe        bool     `json:"retrySafe"`
	PermissionChecks []string `json:"permissionChecks"`
	Approval         string   `json:"approval"`
	Cost             string   `json:"cost"`
	Status           string   `json:"status"`
	Output           any      `json:"output,omitempty"`
	Error            string   `json:"error,omitempty"`
}
type Preview struct {
	Valid             bool          `json:"valid"`
	Mode              string        `json:"mode"`
	EffectsDispatched bool          `json:"effectsDispatched"`
	Parallelism       int           `json:"parallelism"`
	Diagnostics       []string      `json:"diagnostics"`
	Nodes             []PreviewNode `json:"nodes"`
}

// PreviewDefinition never invokes registered runtime operators. Dry-run executes
// only built-in pure transformations; missing external data blocks dependants.
func (e *Engine) PreviewDefinition(def *domain.Definition, input any, dryRun bool) Preview {
	p := Preview{Valid: true, Mode: "plan", Parallelism: 1, Diagnostics: []string{}, Nodes: []PreviewNode{}}
	if dryRun {
		p.Mode = "dry_run"
	}
	if err := domain.ValidateDefinition(def); err != nil {
		p.Valid = false
		p.Diagnostics = append(p.Diagnostics, err.Error())
		return p
	}
	if def.Parallelism > 0 {
		p.Parallelism = def.Parallelism
	}
	if err := e.Validate(def); err != nil {
		p.Valid = false
		p.Diagnostics = append(p.Diagnostics, err.Error())
	}
	flat, err := expand(def)
	if err != nil {
		p.Valid = false
		p.Diagnostics = append(p.Diagnostics, err.Error())
		return p
	}
	input, err = normalized(input)
	if err != nil {
		p.Valid = false
		p.Diagnostics = append(p.Diagnostics, err.Error())
		return p
	}
	nodes := map[string]domain.FlowNode{}
	incoming := map[string][]domain.FlowEdge{}
	states := map[string]string{}
	outputs := map[string]any{}
	for _, n := range flat.Nodes {
		nodes[n.ID] = n
	}
	for _, edge := range flat.Edges {
		incoming[edge.To] = append(incoming[edge.To], edge)
	}
	for _, id := range ordered(flat) {
		n := nodes[id]
		_, known := e.operators[n.Operator]
		report := PreviewNode{NodeID: id, Operator: n.Operator, Available: known && e.unavailable[n.Operator] == "", Reason: e.unavailable[n.Operator], Effect: OperatorEffect(n.Operator), RetrySafe: RetrySafe(n.Operator), PermissionChecks: []string{"current project owner/editor"}, Approval: "none", Cost: "none", Status: "planned"}
		if !known {
			report.Reason = "operator is not registered"
		}
		switch n.Operator {
		case "human.approval", "human.input":
			report.Approval = "required"
			report.PermissionChecks = append(report.PermissionChecks, "independent assigned reviewer with current project membership")
		case "connector.invoke", "tool.invoke", "connector.compensate":
			report.Approval = "policy"
			if n.Operator == "connector.compensate" {
				report.Approval = "required"
			}
			report.Cost = "unknown"
			report.PermissionChecks = append(report.PermissionChecks, "current connector policy, target allowlist and operation contract", "gateway approval bound to exact invocation")
		case "llm.chat", "llm.answer":
			report.Cost = "variable"
			report.PermissionChecks = append(report.PermissionChecks, "current model route, membership, quota and budget")
		case "knowledge.query", "kb.query", "decisions.consolidate":
			report.Cost = "unknown"
			report.PermissionChecks = append(report.PermissionChecks, "current source data access")
		case "agent.trigger", "agent.ci-repair", "agent.ci-result":
			report.Cost = "variable"
			report.PermissionChecks = append(report.PermissionChecks, "reviewed automation binding and current Thread session ownership", "current project delegation and Bot capability grants")
		case "delegation.create", "computer-use.request":
			report.Cost = "unknown"
			report.PermissionChecks = append(report.PermissionChecks, "current project delegation and capability grants")
		}
		if dryRun {
			blocked := false
			for _, edge := range incoming[id] {
				if states[edge.From] != "succeeded" && states[edge.From] != "skipped" {
					blocked = true
				}
			}
			if blocked {
				report.Status = "blocked"
				report.Reason = "upstream output is unavailable in pure dry-run"
				states[id] = "blocked"
			} else {
				value, active, evalErr := prepareNodeInput(n, incoming[id], nodes, states, outputs, input)
				switch {
				case evalErr != nil:
					report.Status = "error"
					report.Error = evalErr.Error()
					states[id] = "failed"
				case !active:
					report.Status = "skipped"
					states[id] = "skipped"
				case !purePreview(n.Operator):
					report.Status = "blocked"
					report.Reason = "runtime operator is not dispatched by pure dry-run"
					states[id] = "blocked"
				default:
					if len(n.InputSchema) > 0 {
						raw, _ := json.Marshal(value)
						evalErr = contract.Validate(n.InputSchema, raw)
					}
					if evalErr == nil && n.Operator == "condition" {
						path, _ := n.Config["path"].(string)
						var selected any
						selected, evalErr = pointer(value, path)
						if evalErr == nil {
							a, _ := json.Marshal(selected)
							b, _ := json.Marshal(n.Config["equals"])
							value = string(a) == string(b)
						}
					}
					if evalErr == nil && len(n.OutputSchema) > 0 {
						raw, _ := json.Marshal(value)
						evalErr = contract.Validate(n.OutputSchema, raw)
					}
					if evalErr != nil {
						report.Status = "error"
						report.Error = evalErr.Error()
						states[id] = "failed"
					} else {
						report.Status = "evaluated"
						report.Output = value
						states[id] = "succeeded"
						outputs[id] = value
					}
				}
				if report.Status == "error" {
					p.Diagnostics = append(p.Diagnostics, fmt.Sprintf("node %s: %s", id, report.Error))
				}
			}
		}
		p.Nodes = append(p.Nodes, report)
	}
	return p
}
func purePreview(operator string) bool {
	switch operator {
	case "identity", "echo", "condition", "join":
		return true
	}
	return false
}
